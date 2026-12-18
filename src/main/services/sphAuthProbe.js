"use strict";

import { net, session } from "electron";
import {
  SPH_AUTH_PROBE,
  isSphLoginUrl,
  isSphSessionInvalid,
  isSphSessionValid,
  sphInvalidReason,
} from "../../shared/loginState.js";

const DEFAULT_TIMEOUT_MS = 12000;

/**
 * 明确代表视频号登录态失效/吊销的服务端错误码。
 * 仅在命中这些明确鉴权码、明确鉴权失败文案或登录页重定向/HTML 时才返回 state="expired"；
 * 普通网络异常、超时、request failed、非 HTML 畸形 JSON 或 5xx 一律返回 state="unknown"。
 */
export const EXPLICIT_SPH_AUTH_EXPIRED_CODES = new Set([300330, 300333, 300334]);

const HTML_BODY_RE = /^\s*(?:<!doctype\s+html|<html\b)/i;
// 仅匹配可确认的登录表单、密码输入框、登录跳转脚本/Meta、明确登录容器或明确掉登提示；
// 绝不凭孤立词（qrcode / 二维码 / 扫码 / login / 微信登录）误判维护页、帮助页或错误页。
const CONFIRMED_LOGIN_HTML_RE = /(?:action=["'][^"']*(?:\/login|\/signin|passport\.)|<input[^>]+type=["']password["']|(?:location\.href|window\.location(?:\.href)?|http-equiv=["']refresh["'][^>]+url)\s*=\s*["']?[^;"']*(?:\/login|\/cgi-bin\/login|connect\/qrconnect|passport\.)|id=["'](?:login[-_]?form|login[-_]?box|qrcode[-_]?login)["']|class=["'][^"']*(?:login-(?:page|box|form|container|qrcode)|qr-login-box)|请先登录|请重新登录|登录已过期|会话已失效|扫码登录已失效)/i;
const NETWORK_OR_TRANSIENT_RE = /\b(?:request\s+failed|network|timeout|timed?\s*out|econnreset|econnrefused|enotfound|fetch\s+failed)\b/i;
const EXPLICIT_AUTH_MESSAGE_RE = /(?:未登录|登录已?过期|会话已?失效|请重新扫码|请先登录|session\s*(?:expired|invalid)|auth\s*(?:failed|expired|invalid)|need\s*login|please\s*login|login\s*required)/i;

function extractErrCode(payload) {
  if (!payload || typeof payload !== "object") return undefined;
  const raw = payload.errCode != null ? payload.errCode : payload.errcode;
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function extractErrMsg(payload) {
  if (!payload || typeof payload !== "object") return "";
  return String(payload.errMsg || payload.errmsg || payload.message || "").trim();
}

/**
 * 纯函数：将视频号 auth_data JSON 响应归类为严格只读的三态结果。
 * - state="valid"   : 明确已登录
 * - state="expired" : 仅在明确鉴权错误码 (300330/300333/300334) 或明确登录失效信号时触发
 * - state="unknown" : 未知错误码或模糊响应，绝不触发误报重新扫码
 */
export function classifySphAuthPayload(payload) {
  if (!payload || typeof payload !== "object") {
    return { state: "unknown", ok: false, reason: "响应结构非对象" };
  }
  const code = extractErrCode(payload);
  const msg = extractErrMsg(payload);

  if (code !== undefined && EXPLICIT_SPH_AUTH_EXPIRED_CODES.has(code)) {
    return {
      state: "expired",
      ok: true,
      loggedIn: false,
      errCode: code,
      reason: sphInvalidReason(code) || msg || `视频号会话已失效（errCode=${code}）`,
    };
  }
  if (isSphSessionInvalid(payload)) {
    return {
      state: "expired",
      ok: true,
      loggedIn: false,
      ...(code !== undefined ? { errCode: code } : {}),
      reason: (code !== undefined ? sphInvalidReason(code) : "") || msg || "视频号会话已失效",
    };
  }
  if (isSphSessionValid(payload)) {
    return { state: "valid", ok: true, loggedIn: true, errCode: 0, reason: "" };
  }
  if (msg && !NETWORK_OR_TRANSIENT_RE.test(msg) && EXPLICIT_AUTH_MESSAGE_RE.test(msg)) {
    return {
      state: "expired",
      ok: true,
      loggedIn: false,
      ...(code !== undefined ? { errCode: code } : {}),
      reason: msg,
    };
  }
  // 其它错误码或网络/瞬态异常一律按 unknown 处理，绝不误判为登录过期
  return {
    state: "unknown",
    ok: false,
    ...(code !== undefined ? { errCode: code } : {}),
    reason: code !== undefined ? `未知 errCode=${code}` : (msg || "未知鉴权响应"),
  };
}

/**
 * 纯函数：将 HTTP 响应归类为三态结果（HTML 登录页 -> expired；非 HTML 畸形 JSON / 5xx -> unknown）。
 */
export function classifySphHttpResponse({ statusCode = 0, contentType = "", raw = "" } = {}) {
  const ct = String(contentType || "");
  const body = String(raw || "");
  // 优先隔离 5xx 服务端/网关故障、429 限流与 408 超时（无论返回 HTML 还是 JSON，哪怕正文含登录措辞），一律按 unknown 处理
  if (statusCode >= 500) {
    return {
      state: "unknown",
      ok: false,
      reason: `服务端异常 (status=${statusCode})`,
    };
  }
  if (statusCode === 429) {
    return {
      state: "unknown",
      ok: false,
      reason: "请求被限流 (status=429)",
    };
  }
  if (statusCode === 408) {
    return {
      state: "unknown",
      ok: false,
      reason: "请求超时 (status=408)",
    };
  }
  if (/text\/html/i.test(ct) || HTML_BODY_RE.test(body)) {
    // 仅在响应体具备明确登录页结构/文案时才判定 expired；
    // 401/403 无明确登录信号的 HTML 及泛化包含 "login" 字样的 200 页面一律保持 unknown
    const confirmedLogin = CONFIRMED_LOGIN_HTML_RE.test(body);
    if (confirmedLogin) {
      return {
        state: "expired",
        ok: true,
        loggedIn: false,
        reason: "视频号会话已失效（返回登录页）",
      };
    }
    return {
      state: "unknown",
      ok: false,
      reason: `返回非预期 HTML（未确认登录页, status=${statusCode}）`,
    };
  }
  let payload = null;
  try {
    payload = JSON.parse(body);
  } catch (_) {
    return {
      state: "unknown",
      ok: false,
      reason: `响应非 JSON (status=${statusCode})`,
    };
  }
  return classifySphAuthPayload(payload);
}

/**
 * 真实探测视频号会话是否仍然有效（严格只读，不修改 Cookie jar，不调用备份恢复）。
 *
 * 三态语义：
 * - state: "valid"   （ok: true,  loggedIn: true）  确认会话有效
 * - state: "expired" （ok: true,  loggedIn: false） 明确登录态失效/吊销
 * - state: "unknown" （ok: false）                  网络异常/超时/非 JSON/5xx/未知错误码
 *
 * 走传入 partition 对应的 session，因此会自动带上该分区的 cookie，
 * 不需要手工拼 Cookie 头，也不会影响其他分区。
 *
 * partition 必须是完整值（如 `persist:sph视频号`），不要做 phone 那套
 * `split("-")[0]` 裁剪：partition 里一旦含 `-`，裁剪后就会打在一个没有
 * cookie 的空 session 上，服务端回 300330，把正常账号误判成未登录。
 *
 * @param {string} partition 完整 partition，如 `persist:sph视频号`
 * @param {number} [timeoutMs]
 * @returns {Promise<{state:"valid"|"expired"|"unknown", ok:boolean, loggedIn?:boolean, errCode?:number, reason?:string}>}
 */
function probeRequest(partition, timeoutMs, cookieHeader = null) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    let request;
    try {
      const ses = session.fromPartition(String(partition || ""));
      request = net.request({
        method: SPH_AUTH_PROBE.method,
        url: SPH_AUTH_PROBE.url,
        session: ses,
        useSessionCookies: cookieHeader === null,
        // 用 manual 自己跟随：失效会话若被 302 到 login.html，能立刻判定未登录，
        // 而不是拿到一坨 HTML 后 JSON 解析失败、退回 cookie 判定继续显示「已登录」。
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/plain, */*",
          Origin: "https://channels.weixin.qq.com",
          Referer: SPH_AUTH_PROBE.referer,
          ...(cookieHeader === null ? {} : { Cookie: cookieHeader }),
        },
      });
    } catch (e) {
      return done({
        state: "unknown",
        ok: false,
        reason: cookieHeader === null ? `创建请求失败: ${e.message || e}` : "创建候选会话请求失败",
      });
    }

    const timer = setTimeout(() => {
      try {
        request.abort();
      } catch (_) {
        /* ignore */
      }
      done({ state: "unknown", ok: false, reason: "探测超时" });
    }, timeoutMs);

    // 302/303 到登录页 = 会话已失效。manual 模式下必须在事件内同步放行，
    // 否则请求被取消；这里对登录页直接判失效，其余跳转照常跟随。
    request.on("redirect", (statusCode, method, redirectUrl) => {
      if (isSphLoginUrl(redirectUrl)) {
        clearTimeout(timer);
        try {
          request.abort();
        } catch (_) {
          /* ignore */
        }
        return done({
          state: "expired",
          ok: true,
          loggedIn: false,
          reason: `视频号会话已失效（${statusCode} 跳转登录页）`,
        });
      }
      try {
        request.followRedirect();
      } catch (_) {
        clearTimeout(timer);
        done({ state: "unknown", ok: false, reason: "跟随重定向失败" });
      }
    });

    request.on("response", (response) => {
      let raw = "";
      response.on("data", (chunk) => {
        raw += chunk;
      });
      response.on("end", () => {
        clearTimeout(timer);
        const contentType = String(
          (response.headers && response.headers["content-type"]) || ""
        );
        return done(
          classifySphHttpResponse({
            statusCode: response.statusCode,
            contentType,
            raw,
          })
        );
      });
    });

    request.on("error", (e) => {
      clearTimeout(timer);
      done({
        state: "unknown",
        ok: false,
        reason: cookieHeader === null ? `请求失败: ${(e && e.message) || e}` : "候选会话请求失败",
      });
    });

    request.write(SPH_AUTH_PROBE.body);
    request.end();
  });
}

/** 普通状态检查只读 Cookie，不自动修改会话，不调用备份恢复。 */
export function probeSphSession(partition, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return probeRequest(partition, timeoutMs);
}

/** 在原分区/代理下验证候选 Cookie 头，不先改写 Cookie jar，也不打印凭据。 */
export function probeSphCookieSet(partition, cookies, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const target = new URL(SPH_AUTH_PROBE.url);
  const matching = cookies.filter(cookie => {
    const domain = String(cookie.domain || "").replace(/^\./, "");
    const hostMatches = cookie.hostOnly ? target.hostname === domain :
      target.hostname === domain || target.hostname.endsWith("." + domain);
    const p = cookie.path || "/";
    const pathMatches = target.pathname === p || (target.pathname.startsWith(p) && (p.endsWith("/") || target.pathname[p.length] === "/"));
    const exp = cookie.expirationDate == null ? cookie.expires : cookie.expirationDate;
    return hostMatches && pathMatches && (!(exp > 0) || exp * 1000 > Date.now());
  });
  const header = matching.map(cookie => cookie.name + "=" + cookie.value).join("; ");
  return probeRequest(partition, timeoutMs, header);
}

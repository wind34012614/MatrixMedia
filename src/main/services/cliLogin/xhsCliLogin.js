"use strict";

import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { BrowserWindow, app, nativeImage, session as electronSession } from "electron";
import pie from "puppeteer-in-electron";
import puppeteerCore from "puppeteer-core";
import { addExtra } from "puppeteer-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import ptConfig from "../../config/ptConfig";
import { canonicalAccountPartition } from "../../../shared/accountPartition.js";
import { evaluateLoginCookies, XHS_LOGIN_COOKIE_NAMES } from "../../../shared/loginState.js";
import {
  clearTerminalScreen,
  nativeImageToTerminalQrLines,
} from "./qrBitmapToBlocks.js";
import {
  tryDecodeQrPayloadFromNativeImage,
  renderQrPayloadWithQrcodeTerminal,
  writeLoginQrPngFile,
} from "./terminalQrQrcodeTerminal.js";
import {
  CLI_LOGIN_QR_FIRST_DELAY_MS,
  CLI_LOGIN_QR_REFRESH_MS,
  cliLoginQrTerminalBlockWidth,
} from "./cliLoginQrRefresh.js";

const puppeteer = addExtra(puppeteerCore);
puppeteer.use(StealthPlugin());

export const XHS_ORIGIN = "https://creator.xiaohongshu.com";
export const XHS_LOGIN_URL = "https://creator.xiaohongshu.com/login";

export function normalizeXhsPartition(partition) {
  return canonicalAccountPartition(partition, "小红书");
}

/**
 * 判断导航错误是否为 Electron 在登录重定向期间抛出的良性 ERR_ABORTED (-3)。
 * @param {any} err
 * @returns {boolean}
 */
export function isAbortedNavigationError(err) {
  if (!err) return false;
  return (
    err.code === "ERR_ABORTED" ||
    err.errno === -3 ||
    String(err.message || "").includes("ERR_ABORTED")
  );
}

/**
 * 判定小红书会话是否已登录：复用 shared/loginState.js 的 evaluateLoginCookies，
 * 校验全部 XHS_LOGIN_COOKIE_NAMES 均存在且未过期。
 * @param {string} partition
 * @param {number} [nowMs]
 * @returns {Promise<boolean>}
 */
export async function hasXhsSession(partition, nowMs = Date.now()) {
  const part = normalizeXhsPartition(partition);
  const ses = electronSession.fromPartition(part);
  const cookies = await ses.cookies.get({ url: XHS_ORIGIN });
  return evaluateLoginCookies("小红书", cookies, nowMs).loggedIn;
}

/**
 * 备份当前 partition 下整分区 Cookie（用于 --force 登录失败/超时/中断时无损恢复）。
 */
export async function snapshotXhsCookies(ses) {
  if (!ses || !ses.cookies || typeof ses.cookies.get !== "function") return [];
  // 与整分区 clearStorageData({ storages: ["cookies"] }) 范围保持一致，备份整分区 Cookie
  const all = await ses.cookies.get({});
  return Array.isArray(all) ? all.map((c) => ({ ...c })) : [];
}

/**
 * 恢复先前备份的小红书 Cookie 到 session，并刷盘。
 */
export async function restoreXhsCookies(ses, backupCookies) {
  if (!ses || !ses.cookies || typeof ses.cookies.set !== "function") return 0;
  if (!Array.isArray(backupCookies) || backupCookies.length === 0) return 0;
  let restored = 0;
  for (const c of backupCookies) {
    if (!c || !c.name) continue;
    const host = String(c.domain || "creator.xiaohongshu.com").replace(/^\./, "");
    const url = (c.secure ? "https://" : "http://") + host + (c.path || "/");
    const details = {
      url,
      name: c.name,
      value: c.value || "",
      path: c.path || "/",
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly),
    };
    if (c.domain && !c.hostOnly) details.domain = c.domain;
    if (c.expirationDate != null && Number.isFinite(Number(c.expirationDate))) {
      details.expirationDate = Number(c.expirationDate);
    }
    if (c.sameSite) details.sameSite = c.sameSite;
    try {
      await ses.cookies.set(details);
      restored += 1;
    } catch (_) {
      // 忽略单条恢复失败，尽量恢复其余 Cookie
    }
  }
  if (restored !== backupCookies.length) return restored;
  // Do not report a completed restore until the restored session is durable.
  if (typeof ses.cookies.flushStore !== "function" || typeof ses.flushStorageData !== "function") {
    throw new Error("ROLLBACK_PERSISTENCE_UNAVAILABLE");
  }
  await ses.cookies.flushStore();
  await ses.flushStorageData();
  return restored;
}

export function getBackupFilePath(partition, baseDir = os.tmpdir()) {
  const hash = crypto.createHash("sha256").update(String(partition || "")).digest("hex").slice(0, 16);
  return path.join(baseDir, `matrixmedia-xhs-backup-${hash}.json`);
}

export function writeCookieBackupFile(backupPath, cookies) {
  if (!backupPath) return false;
  const dir = path.dirname(backupPath);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    backupPath,
    JSON.stringify({ version: 1, cookies: Array.isArray(cookies) ? cookies : [] }),
    { mode: 0o600 }
  );
  return true;
}

export function readCookieBackupFile(backupPath) {
  if (!backupPath || !fs.existsSync(backupPath)) return null;
  const parsed = JSON.parse(fs.readFileSync(backupPath, "utf8"));
  return Array.isArray(parsed && parsed.cookies) ? parsed.cookies : null;
}

export function removeCookieBackupFile(backupPath) {
  try {
    if (backupPath && fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
  } catch (_) {
    // ignore cleanup error
  }
}

export const XHS_SWITCH_TO_QR_SCRIPT = `(function () {
  var qrImg = document.querySelector('img.css-1lhmg90');
  if (qrImg) {
    var qrRect = qrImg.getBoundingClientRect();
    if (qrRect && qrRect.width >= 100 && qrRect.height >= 100 && qrRect.bottom > 0 && qrRect.right > 0) {
      return { switched: false, reason: 'already_qr' };
    }
  }
  var bodyText = (document.body && document.body.innerText) || '';
  if (bodyText.indexOf('APP扫一扫登录') >= 0) {
    return { switched: false, reason: 'already_qr_text' };
  }
  var toggle = document.querySelector('img.css-wemwzq');
  if (!toggle) {
    return { switched: false, reason: 'no_toggle' };
  }
  var tr = toggle.getBoundingClientRect();
  if (!tr || tr.width <= 0 || tr.height <= 0 || tr.bottom <= 0 || tr.right <= 0) {
    return { switched: false, reason: 'toggle_hidden' };
  }
  toggle.click();
  return { switched: true, reason: 'clicked_toggle' };
})()`;

export const XHS_QR_CAPTURE_SCRIPT = `(function () {
  var selectors = [
    'img.css-1lhmg90',
    'img[alt="二维码"]',
    'img[alt*="二维码"]',
    '.qrcode-img img',
    'img.qrcode-img',
    '.qrcode img',
    '.login-container .qrcode img',
    '.login-box .qrcode img',
    '[class*="qrcode"] img',
    '[class*="qr-code"] img',
    'img[src*="qrcode"]',
    'img[src^="data:image/"]'
  ];
  function toBase64Data(src) {
    if (!src || String(src).indexOf('data:image/') !== 0) return null;
    var comma = String(src).indexOf(',');
    return comma >= 0 ? String(src).slice(comma + 1) : null;
  }
  function isExcludedToggle(el) {
    if (!el) return true;
    var cls = typeof el.className === 'string' ? el.className : '';
    if (cls.indexOf('css-wemwzq') >= 0) return true;
    if (el.classList && typeof el.classList.contains === 'function' && el.classList.contains('css-wemwzq')) return true;
    if (typeof el.matches === 'function') {
      try {
        if (el.matches('.css-wemwzq')) return true;
      } catch (_) {}
    }
    return false;
  }
  function isVisibleQrRect(r) {
    return r && r.width >= 100 && r.height >= 100 && r.bottom > 0 && r.right > 0;
  }
  function queryAllSafe(sel) {
    if (typeof document.querySelectorAll === 'function') {
      return document.querySelectorAll(sel) || [];
    }
    var single = document.querySelector(sel);
    return single ? [single] : [];
  }
  for (var i = 0; i < selectors.length; i++) {
    var imgs = queryAllSafe(selectors[i]);
    for (var k = 0; k < imgs.length; k++) {
      var img = imgs[k];
      if (!img || isExcludedToggle(img)) continue;
      var r = img.getBoundingClientRect();
      if (!isVisibleQrRect(r)) continue;
      var b64 = toBase64Data(img.currentSrc || img.src);
      if (b64) {
        return { kind: 'dataUrl', base64: b64 };
      }
      return {
        kind: 'rect',
        x: Math.max(0, Math.floor(r.left) - 12),
        y: Math.max(0, Math.floor(r.top) - 12),
        width: Math.ceil(r.width) + 24,
        height: Math.ceil(r.height) + 24
      };
    }
  }
  var canvasSelectors = [
    '.qrcode-img canvas',
    '.qrcode canvas',
    '[class*="qrcode"] canvas',
    '[class*="qr-code"] canvas',
    '.login-container canvas',
    'canvas'
  ];
  for (var j = 0; j < canvasSelectors.length; j++) {
    var cvs = queryAllSafe(canvasSelectors[j]);
    for (var m = 0; m < cvs.length; m++) {
      var cv = cvs[m];
      if (!cv || isExcludedToggle(cv)) continue;
      var cr = cv.getBoundingClientRect();
      if (!isVisibleQrRect(cr)) continue;
      try {
        var cb64 = toBase64Data(cv.toDataURL('image/png'));
        if (cb64) return { kind: 'dataUrl', base64: cb64 };
      } catch (_) {}
      return {
        kind: 'rect',
        x: Math.max(0, Math.floor(cr.left) - 12),
        y: Math.max(0, Math.floor(cr.top) - 12),
        width: Math.ceil(cr.width) + 24,
        height: Math.ceil(cr.height) + 24
      };
    }
  }
  return { kind: 'none' };
})()`;

async function writeXhsQrToStdout(image, partitionLabel) {
  if (!process.stdout.isTTY) return;
  const { width } = image.getSize();
  const termW = cliLoginQrTerminalBlockWidth(width);
  const payload = tryDecodeQrPayloadFromNativeImage(image, { retryBinarized: true });
  let bodyLines;
  let modeHint;
  if (payload) {
    const art = await renderQrPayloadWithQrcodeTerminal(payload);
    bodyLines = art.split(/\n/);
    modeHint = "（jsQR + qrcode-terminal）";
  } else {
    bodyLines = nativeImageToTerminalQrLines(image, termW);
    modeHint = "（栅格）";
  }
  const bar = "-".repeat(Math.min(Math.max(termW, 28), 76));
  clearTerminalScreen();
  process.stdout.write(
    `\x1b[0m小红书扫码登录 ${modeHint}  partition: ${partitionLabel}\n${bar}\n\n`
  );
  for (const line of bodyLines) {
    process.stdout.write(line + "\n");
  }
  process.stdout.write(
    `\n${bar}\n请使用小红书 App 扫码登录；保存图: --save-qr-png。\n`
  );
}

async function paintXhsLoginQr(page, { partitionLabel, saveQrPngPath }) {
  try {
    const sw = await page.evaluate(XHS_SWITCH_TO_QR_SCRIPT);
    if (sw && sw.switched) {
      await new Promise((r) => setTimeout(r, 2000));
    }
  } catch (_) {
    // 切换按钮不存在或页面跳转中，继续尝试直接抓码
  }

  let probe = { kind: "none" };
  try {
    probe = (await page.evaluate(XHS_QR_CAPTURE_SCRIPT)) || { kind: "none" };
  } catch (_) {
    probe = { kind: "none" };
  }

  let rawBuf = null;
  let fromDataUrl = false;
  if (probe.kind === "dataUrl" && probe.base64) {
    rawBuf = Buffer.from(probe.base64, "base64");
    fromDataUrl = true;
  } else if (probe.kind === "rect" && probe.width > 0 && probe.height > 0) {
    rawBuf = await page.screenshot({
      type: "png",
      clip: {
        x: probe.x,
        y: probe.y,
        width: probe.width,
        height: probe.height,
      },
    });
  } else {
    rawBuf = await page.screenshot({ type: "png" });
  }

  if (!rawBuf || rawBuf.length <= 100) return false;
  const image = nativeImage.createFromBuffer(rawBuf);
  if (image.isEmpty()) return false;

  if (saveQrPngPath) {
    try {
      writeLoginQrPngFile({ image, saveQrPngPath, rawBuf, fromDataUrl });
    } catch (e) {
      console.error("写入 --save-qr-png 失败:", e.message);
    }
  }
  if (process.stdout.isTTY) {
    await writeXhsQrToStdout(image, partitionLabel);
  }
  return true;
}

/**
 * CLI：打开小红书创作中心（未登录自动跳转扫码页），截取二维码写 PNG / 终端展示，
 * 轮询 shared/loginState.js 中定义的小红书登录 Cookie 判断登录成功并刷盘退出。
 * @param {{ partition: string, show?: boolean, terminalQr?: boolean, timeoutMs: number, saveQrPngPath?: string | null, force?: boolean }} opts
 * @returns {Promise<number>} 退出码
 */
export async function runXhsCliLogin({
  partition,
  show = false,
  terminalQr = true,
  timeoutMs,
  saveQrPngPath = null,
  force = false,
}) {
  const cfg = ptConfig.小红书;
  if (!cfg) {
    console.error("内部错误: 未找到小红书 ptConfig");
    return 1;
  }

  const part = normalizeXhsPartition(partition);
  const startUrl = cfg.index || XHS_LOGIN_URL;
  const cookieLabel = XHS_LOGIN_COOKIE_NAMES.join(" + ");

  let backupCookies = [];
  let backupFilePath = null;
  let forceCleared = !force;
  if (!force && await hasXhsSession(part)) {
    console.log(`小红书：当前 partition 已存在有效登录 Cookie（${cookieLabel}），无需再次登录。`);
    return 0;
  }

  const useTerminalQr = Boolean(terminalQr && process.stdout.isTTY);
  if (terminalQr && !process.stdout.isTTY) {
    console.warn(
      "提示: stdout 非 TTY，无法绘制终端二维码方块图。可配合 --save-qr-png 或在有显示环境用 xvfb-run -a。"
    );
  }
  if (!useTerminalQr && !show && !saveQrPngPath) {
    console.error("错误: 当前环境无法使用终端二维码且未指定 --show / --save-qr-png，无法继续登录。");
    return 2;
  }

  return await new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;
    let qrTimer = null;
    let deadlineTimer = null;
    /** @type {import("puppeteer").Browser | null} */
    let pieBrowser = null;
    /** @type {import("puppeteer").Page | null} */
    let piePage = null;
    /** @type {import("electron").BrowserWindow | null} */
    let win = null;
    let onSignalInt = null;
    let onSignalTerm = null;

    const finish = async (code, opts = {}) => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (qrTimer) clearInterval(qrTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);

      let finalCode = code;
      let finalLog = opts.log;
      let finalClearTerminal = Boolean(opts.clearTerminal);

      const attemptRollback = async () => {
        const cookiesToRestore =
          backupCookies.length > 0
            ? backupCookies
            : (readCookieBackupFile(backupFilePath) || []);
        if (!forceCleared || cookiesToRestore.length === 0) {
          return true;
        }
        try {
          const ses = electronSession.fromPartition(part);
          const restored = await restoreXhsCookies(ses, cookiesToRestore);
          if (restored < cookiesToRestore.length) {
            console.error(
              `警告: 仅恢复了 ${restored}/${cookiesToRestore.length} 条旧小红书 Cookie，请检查会话状态。`
            );
            return false;
          }
          removeCookieBackupFile(backupFilePath);
          backupFilePath = null;
          return true;
        } catch (e) {
          console.error("恢复旧小红书 Cookie 失败:", (e && e.message) || String(e));
          return false;
        }
      };

      if (finalCode === 0) {
        try {
          const ses = electronSession.fromPartition(part);
          if (ses && ses.cookies && typeof ses.cookies.flushStore === "function") {
            await ses.cookies.flushStore();
          }
          if (ses && typeof ses.flushStorageData === "function") {
            await ses.flushStorageData();
          }
          const persisted = await hasXhsSession(part);
          if (!persisted) {
            throw new Error(`POST_FLUSH_SESSION_MISSING: flush 后未检测到完整有效小红书 Cookie（${cookieLabel}）`);
          }
          removeCookieBackupFile(backupFilePath);
          backupFilePath = null;
        } catch (e) {
          const reason = (e && e.message) || String(e);
          console.error("小红书登录状态持久化失败，拒绝返回成功:", reason);
          const rolledBack = await attemptRollback();
          if (!rolledBack && backupFilePath) {
            console.error("旧会话磁盘备份已保留用于人工/后续恢复:", backupFilePath);
          }
          finalCode = 1;
          finalLog = null;
          finalClearTerminal = false;
        }
      } else if (force) {
        const rolledBack = await attemptRollback();
        if (!rolledBack && backupFilePath) {
          console.error("旧会话磁盘备份已保留用于人工/后续恢复:", backupFilePath);
        }
      }

      try {
        if (pieBrowser && typeof pieBrowser.disconnect === "function") {
          pieBrowser.disconnect();
        }
      } catch (_) {
        // 忽略
      }
      pieBrowser = null;
      piePage = null;
      try {
        if (win && !win.isDestroyed()) {
          win.removeAllListeners("closed");
          win.close();
        }
      } catch (_) {
        // 忽略关窗异常
      }
      win = null;
      if (typeof onSignalInt === "function") process.removeListener("SIGINT", onSignalInt);
      if (typeof onSignalTerm === "function") process.removeListener("SIGTERM", onSignalTerm);
      if (finalClearTerminal && useTerminalQr && process.stdout.isTTY) {
        clearTerminalScreen();
      }
      if (finalLog) {
        console.log(finalLog);
      }
      resolve(finalCode);
    };

    (async () => {
      try {
        pieBrowser = await pie.connect(app, puppeteer);
      } catch (e) {
        console.error("无法连接 Puppeteer-in-Electron（小红书扫码依赖 CDP）:", e.message);
        finish(1, {});
        return;
      }

      win = new BrowserWindow({
        width: 1100,
        height: 820,
        show: Boolean(show),
        paintWhenInitiallyHidden: true,
        autoHideMenuBar: true,
        skipTaskbar: true,
        focusable: Boolean(show),
        hasShadow: false,
        webPreferences: {
          partition: part,
          nodeIntegration: false,
          contextIsolation: true,
          devTools: Boolean(show),
          backgroundThrottling: false,
        },
      });

      win.on("closed", () => {
        if (!settled) {
          console.error("登录窗口已关闭，未完成登录检测。");
          finish(3, {});
        }
      });

      if (cfg.useragent) {
        win.webContents.setUserAgent(cfg.useragent);
      }

      try {
        await win.loadURL(startUrl);
      } catch (err) {
        if (isAbortedNavigationError(err)) {
          console.warn("忽略小红书登录页跳转中的 ERR_ABORTED:", err.message || String(err));
        } else {
          console.error("加载小红书创作中心失败:", err);
          finish(1, {});
          return;
        }
      }

      try {
        piePage = await pie.getPage(pieBrowser, win);
      } catch (e) {
        console.error("无法取得 Puppeteer Page（须在加载 URL 后附加）:", e.message);
        finish(1, {});
        return;
      }

      // 仅在参数校验、浏览器连接、页面加载全部成功后才清理 --force 旧会话；
      // 清理前先快照备份；若清理失败则直接 fail-closed 返回，绝不把旧 Cookie 误判为新登录成功。
      if (force) {
        try {
          const ses = electronSession.fromPartition(part);
          backupCookies = await snapshotXhsCookies(ses);
          if (backupCookies.length > 0) {
            const baseDir =
              app && typeof app.getPath === "function"
                ? path.join(app.getPath("userData"), "cli-login-backups")
                : os.tmpdir();
            backupFilePath = getBackupFilePath(part, baseDir);
            writeCookieBackupFile(backupFilePath, backupCookies);
          }
          onSignalInt = () => {
            console.error("收到中断信号 (SIGINT)，正在恢复旧小红书会话...");
            finish(130, {});
          };
          onSignalTerm = () => {
            console.error("收到终止信号 (SIGTERM)，正在恢复旧小红书会话...");
            finish(143, {});
          };
          process.once("SIGINT", onSignalInt);
          process.once("SIGTERM", onSignalTerm);
          await ses.clearStorageData({ storages: ["cookies"] });
          // clearStorageData 成功后立即置真，确保后续 flushStore 抛错时失败出口仍能恢复旧会话
          forceCleared = true;
          await ses.cookies.flushStore();
        } catch (e) {
          console.error("清理旧小红书 Cookie 失败，已中止 --force 重登（保留原有会话）:", e.message);
          finish(1, {});
          return;
        }
        try {
          await win.loadURL(startUrl);
        } catch (err) {
          if (isAbortedNavigationError(err)) {
            console.warn("忽略清理旧会话后登录页跳转中的 ERR_ABORTED:", err.message || String(err));
          } else {
            console.error("清理旧会话后重新加载小红书登录页失败:", err);
            finish(1, {});
            return;
          }
        }
      }

      if (show) {
        win.show();
        win.focus();
      }

      const paintOpts = { partitionLabel: part, saveQrPngPath };
      if (useTerminalQr || saveQrPngPath) {
        console.log(
          "正在加载小红书登录页，周期截取二维码（每 " +
            CLI_LOGIN_QR_REFRESH_MS / 1000 +
            "s，Electron CDP）… partition:",
          part
        );
        if (saveQrPngPath) {
          console.log("二维码 PNG 写入路径:", saveQrPngPath);
        }
        let qrPainting = false;
        const triggerQrPaint = () => {
          if (settled || !piePage || qrPainting) return;
          qrPainting = true;
          paintXhsLoginQr(piePage, paintOpts)
            .catch((e) => {
              console.error("截取小红书二维码失败:", e && e.message ? e.message : String(e));
            })
            .finally(() => {
              qrPainting = false;
            });
        };
        qrTimer = setInterval(triggerQrPaint, CLI_LOGIN_QR_REFRESH_MS);
        setTimeout(triggerQrPaint, CLI_LOGIN_QR_FIRST_DELAY_MS);
      } else if (show) {
        console.log("请在浏览器窗口中完成小红书登录。partition:", part);
      }

      pollTimer = setInterval(() => {
        if (!forceCleared) return;
        hasXhsSession(part)
          .then((ok) => {
            if (ok && !settled) {
              finish(0, {
                clearTerminal: true,
                log: "小红书登录成功，会话已写入 partition。",
              });
            }
          })
          .catch((e) => {
            console.error("轮询小红书 Cookie 失败:", e.message);
          });
      }, 2000);

      deadlineTimer = setTimeout(() => {
        if (!settled) {
          console.error(
            `登录等待超时（${Math.round(timeoutMs / 1000)}s），仍未检测到完整有效小红书 Cookie（${cookieLabel}）。`
          );
          finish(3, {});
        }
      }, timeoutMs);
    })().catch((e) => {
      console.error("小红书 CLI 登录初始化失败:", e.message);
      finish(1, {});
    });
  });
}

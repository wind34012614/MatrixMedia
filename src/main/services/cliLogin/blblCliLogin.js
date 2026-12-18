"use strict";

import { BrowserWindow, app, nativeImage, session as electronSession } from "electron";
import pie from "puppeteer-in-electron";
import puppeteerCore from "puppeteer-core";
import { addExtra } from "puppeteer-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import ptConfig from "../../config/ptConfig";
import { canonicalAccountPartition } from "../../../shared/accountPartition.js";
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

export const BILIBILI_ORIGIN = "https://member.bilibili.com";

export function normalizeBilibiliPartition(partition) {
  return canonicalAccountPartition(partition, "哔哩哔哩");
}

/**
 * 判定 B站 会话是否已登录：SESSDATA（主认证 Cookie，与 stats-sync 一致）与 DedeUserID 同时非空。
 * @param {string} partition
 * @returns {Promise<boolean>}
 */
export async function hasBilibiliSession(partition) {
  const part = normalizeBilibiliPartition(partition);
  const ses = electronSession.fromPartition(part);
  const cookies = await ses.cookies.get({ url: BILIBILI_ORIGIN });
  const hasSessData = cookies.some((c) => c.name === "SESSDATA" && c.value);
  const hasUserId = cookies.some((c) => c.name === "DedeUserID" && c.value);
  return hasSessData && hasUserId;
}

/**
 * 备份当前 partition 下 B站 相关 Cookie（用于 --force 登录失败/超时/中断时无损恢复）。
 */
export async function snapshotBilibiliCookies(ses) {
  if (!ses || !ses.cookies || typeof ses.cookies.get !== "function") return [];
  // 与整分区 clearStorageData({ storages: ["cookies"] }) 范围保持一致，备份整分区 Cookie
  const all = await ses.cookies.get({});
  return Array.isArray(all) ? all.map((c) => ({ ...c })) : [];
}

/**
 * 恢复先前备份的 B站 Cookie 到 session，并刷盘。
 */
export async function restoreBilibiliCookies(ses, backupCookies) {
  if (!ses || !ses.cookies || typeof ses.cookies.set !== "function") return 0;
  if (!Array.isArray(backupCookies) || backupCookies.length === 0) return 0;
  let restored = 0;
  for (const c of backupCookies) {
    if (!c || !c.name) continue;
    const host = String(c.domain || "member.bilibili.com").replace(/^\./, "");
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
  if (typeof ses.cookies.flushStore === "function") {
    try {
      await ses.cookies.flushStore();
    } catch (_) {
      // 忽略
    }
  }
  return restored;
}

const BILIBILI_QR_CAPTURE_SCRIPT = `(function () {
  var selectors = [
    '.login-scan-box img',
    '.qrcode-box img',
    '.qrcode-img img',
    'img.qrcode-img',
    '.bili-mini-scan img',
    'img[alt*="二维码"]',
    'img[src*="qrcode"]'
  ];
  function toBase64Data(src) {
    if (!src || String(src).indexOf('data:image/') !== 0) return null;
    var comma = String(src).indexOf(',');
    return comma >= 0 ? String(src).slice(comma + 1) : null;
  }
  function isVisibleRect(r) {
    return r && r.width >= 80 && r.height >= 80 && r.bottom > 0 && r.right > 0;
  }
  for (var i = 0; i < selectors.length; i++) {
    var img = document.querySelector(selectors[i]);
    if (!img) continue;
    var r = img.getBoundingClientRect();
    if (!isVisibleRect(r)) continue;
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
  var canvasSelectors = ['.login-scan-box canvas', '.qrcode-box canvas', '.bili-mini-scan canvas', 'canvas'];
  for (var j = 0; j < canvasSelectors.length; j++) {
    var cv = document.querySelector(canvasSelectors[j]);
    if (!cv) continue;
    var cr = cv.getBoundingClientRect();
    if (!isVisibleRect(cr)) continue;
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
  return { kind: 'none' };
})()`;

async function writeBilibiliQrToStdout(image, partitionLabel) {
  if (!process.stdout.isTTY) return;
  const { width } = image.getSize();
  const termW = cliLoginQrTerminalBlockWidth(width);
  const payload = tryDecodeQrPayloadFromNativeImage(image);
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
    `\x1b[0m哔哩哔哩扫码登录 ${modeHint}  partition: ${partitionLabel}\n${bar}\n\n`
  );
  for (const line of bodyLines) {
    process.stdout.write(line + "\n");
  }
  process.stdout.write(
    `\n${bar}\n请使用哔哩哔哩 App 扫码登录；保存图: --save-qr-png。\n`
  );
}

async function paintBilibiliLoginQr(page, { partitionLabel, saveQrPngPath }) {
  let probe = { kind: "none" };
  try {
    probe = (await page.evaluate(BILIBILI_QR_CAPTURE_SCRIPT)) || { kind: "none" };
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
    await writeBilibiliQrToStdout(image, partitionLabel);
  }
  return true;
}

/**
 * CLI：打开哔哩哔哩创作中心（未登录自动跳转扫码页），截取二维码写 PNG / 终端展示，
 * 轮询 SESSDATA + DedeUserID Cookie 判断登录成功并刷盘退出。
 * @param {{ partition: string, show?: boolean, terminalQr?: boolean, timeoutMs: number, saveQrPngPath?: string | null, force?: boolean }} opts
 * @returns {Promise<number>} 退出码
 */
export async function runBilibiliCliLogin({
  partition,
  show = false,
  terminalQr = true,
  timeoutMs,
  saveQrPngPath = null,
  force = false,
}) {
  const cfg = ptConfig.哔哩哔哩;
  if (!cfg) {
    console.error("内部错误: 未找到哔哩哔哩 ptConfig");
    return 1;
  }

  const part = normalizeBilibiliPartition(partition);

  let backupCookies = [];
  let forceCleared = !force;
  if (!force && await hasBilibiliSession(part)) {
    console.log("哔哩哔哩：当前 partition 已存在登录 Cookie（SESSDATA + DedeUserID），无需再次登录。");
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

    const finish = async (code, opts = {}) => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (qrTimer) clearInterval(qrTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);

      if (code === 0) {
        try {
          const ses = electronSession.fromPartition(part);
          await ses.cookies.flushStore();
          ses.flushStorageData();
        } catch (_) {
          // 忽略
        }
      } else if (forceCleared && backupCookies.length > 0) {
        try {
          const ses = electronSession.fromPartition(part);
          const restored = await restoreBilibiliCookies(ses, backupCookies);
          if (restored < backupCookies.length) {
            console.error(
              `警告: 仅恢复了 ${restored}/${backupCookies.length} 条旧 B站 Cookie，请检查会话状态。`
            );
          }
        } catch (e) {
          console.error("恢复旧 B站 Cookie 失败:", (e && e.message) || String(e));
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
      if (opts.clearTerminal && useTerminalQr && process.stdout.isTTY) {
        clearTerminalScreen();
      }
      if (opts.log) {
        console.log(opts.log);
      }
      resolve(code);
    };

    (async () => {
      try {
        pieBrowser = await pie.connect(app, puppeteer);
      } catch (e) {
        console.error("无法连接 Puppeteer-in-Electron（B站扫码依赖 CDP）:", e.message);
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
        await win.loadURL(cfg.index);
      } catch (err) {
        console.error("加载哔哩哔哩创作中心失败:", err);
        finish(1, {});
        return;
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
          backupCookies = await snapshotBilibiliCookies(ses);
          await ses.clearStorageData({ storages: ["cookies"] });
          // clearStorageData 成功后立即置真，确保后续 flushStore 抛错时失败出口仍能恢复旧会话
          forceCleared = true;
          await ses.cookies.flushStore();
        } catch (e) {
          console.error("清理旧 B站 Cookie 失败，已中止 --force 重登（保留原有会话）:", e.message);
          finish(1, {});
          return;
        }
        try {
          await win.loadURL(cfg.index);
        } catch (err) {
          console.error("清理旧会话后重新加载哔哩哔哩登录页失败:", err);
          finish(1, {});
          return;
        }
      }

      if (show) {
        win.show();
        win.focus();
      }

      const paintOpts = { partitionLabel: part, saveQrPngPath };
      if (useTerminalQr || saveQrPngPath) {
        console.log(
          "正在加载哔哩哔哩登录页，周期截取二维码（每 " +
            CLI_LOGIN_QR_REFRESH_MS / 1000 +
            "s，Electron CDP）… partition:",
          part
        );
        if (saveQrPngPath) {
          console.log("二维码 PNG 写入路径:", saveQrPngPath);
        }
        qrTimer = setInterval(() => {
          if (settled || !piePage) return;
          paintBilibiliLoginQr(piePage, paintOpts).catch(() => {});
        }, CLI_LOGIN_QR_REFRESH_MS);
        setTimeout(() => {
          if (!settled && piePage) {
            paintBilibiliLoginQr(piePage, paintOpts).catch(() => {});
          }
        }, CLI_LOGIN_QR_FIRST_DELAY_MS);
      } else if (show) {
        console.log("请在浏览器窗口中完成哔哩哔哩登录。partition:", part);
      }

      pollTimer = setInterval(() => {
        if (!forceCleared) return;
        hasBilibiliSession(part)
          .then((ok) => {
            if (ok && !settled) {
              finish(0, {
                clearTerminal: true,
                log: "哔哩哔哩登录成功，会话已写入 partition。",
              });
            }
          })
          .catch((e) => {
            console.error("轮询 B站 Cookie 失败:", e.message);
          });
      }, 2000);

      deadlineTimer = setTimeout(() => {
        if (!settled) {
          console.error(
            `登录等待超时（${Math.round(timeoutMs / 1000)}s），仍未检测到 SESSDATA + DedeUserID。`
          );
          finish(3, {});
        }
      }, timeoutMs);
    })().catch((e) => {
      console.error("哔哩哔哩 CLI 登录初始化失败:", e.message);
      finish(1, {});
    });
  });
}

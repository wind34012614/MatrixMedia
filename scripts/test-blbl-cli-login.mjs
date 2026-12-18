import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");

// Load parseLoginArgs.js cleanly as ESM regardless of repo package.json type
const parseSrc = fs.readFileSync(path.join(root, "src/main/cli/parseLoginArgs.js"), "utf8");
const tmpParse = path.join("/tmp", `test-parse-login-${Date.now()}.mjs`);
fs.writeFileSync(tmpParse, parseSrc, "utf8");
const { parseLoginArgs } = await import(tmpParse);

const blblSrc = fs.readFileSync(path.join(root, "src/main/services/cliLogin/blblCliLogin.js"), "utf8");

// Load blblCliLogin.js with controllable mocks for connect / clearStorageData
const makeBlblMod = async (tag) => {
  const patched = blblSrc
    .replace(/import \{[\s\S]*?\} from "electron";/, `
      const electronSession = globalThis.__mmMockSession;
      const app = {};
      const nativeImage = { createFromBuffer: () => ({ isEmpty: () => true }) };
      class BrowserWindow {
        constructor() { this.webContents = { setUserAgent() {} }; this._closed = false; }
        on() {}
        removeAllListeners() {}
        async loadURL() {}
        show() {}
        focus() {}
        isDestroyed() { return this._closed; }
        close() { this._closed = true; }
      }
    `)
    .replace(/import pie from "puppeteer-in-electron";/, `
      const pie = {
        connect: async () => {
          if (globalThis.__mmConnectFail) throw new Error("mock connect fail");
          return { disconnect() {} };
        },
        getPage: async () => ({
          evaluate: async () => ({ kind: "none" }),
          screenshot: async () => Buffer.alloc(0),
        }),
      };
    `)
    .replace(/import puppeteerCore from "puppeteer-core";/, "const puppeteerCore = {};")
    .replace(/import \{ addExtra \} from "puppeteer-extra";/, "const addExtra = () => ({ use: () => {} });")
    .replace(/import StealthPlugin from "puppeteer-extra-plugin-stealth";/, "const StealthPlugin = () => ({});")
    .replace(/import ptConfig from "\.\.\/\.\.\/config\/ptConfig";/, 'const ptConfig = { 哔哩哔哩: { index: "https://member.bilibili.com" } };')
    .replace(/import \{ canonicalAccountPartition \} from "\.\.\/\.\.\/\.\.\/shared\/accountPartition\.js";/, 'const canonicalAccountPartition = (p, pt) => (String(p || "").startsWith("persist:") ? String(p) : `persist:${p}${pt}`);')
    .replace(/import \{[\s\S]*?\} from "\.\/qrBitmapToBlocks\.js";/, "const clearTerminalScreen = () => {}; const nativeImageToTerminalQrLines = () => [];")
    .replace(/import \{[\s\S]*?\} from "\.\/terminalQrQrcodeTerminal\.js";/, "const tryDecodeQrPayloadFromNativeImage = () => null; const renderQrPayloadWithQrcodeTerminal = async () => ''; const writeLoginQrPngFile = () => {};")
    .replace(/import \{[\s\S]*?\} from "\.\/cliLoginQrRefresh\.js";/, "const CLI_LOGIN_QR_FIRST_DELAY_MS = 50000; const CLI_LOGIN_QR_REFRESH_MS = 50000; const cliLoginQrTerminalBlockWidth = () => 40;");

  const f = path.join("/tmp", `test-blbl-cli-login-${tag}-${Date.now()}.mjs`);
  fs.writeFileSync(f, patched, "utf8");
  const mod = await import(f);
  return { mod, file: f };
};

const tmpFiles = [tmpParse];
try {
  // 1) blbl / bilibili / 哔哩哔哩 参数解析与 stats-sync partition 一致性
  for (const alias of ["blbl", "bilibili", "哔哩哔哩"]) {
    const r = parseLoginArgs(["-p", alias, "--phone", "郭生一"]);
    assert.equal(r.ok, true, `${alias} should parse cleanly`);
    assert.equal(r.value.platform, "哔哩哔哩");
    assert.equal(r.value.partition, "persist:郭生一哔哩哔哩");
  }
  const subGroup = parseLoginArgs(["-p", "blbl", "--phone", "主号组-副号"]);
  assert.equal(subGroup.ok, true);
  assert.equal(subGroup.value.partition, "persist:主号组哔哩哔哩");

  // 2) Mock session helper
  const store = new Map();
  let clearCalls = 0;
  let clearShouldFail = false;
  let flushShouldFail = false;
  let setShouldFail = false;
  let lastGetFilter = null;
  const getJar = (part) => {
    if (!store.has(part)) store.set(part, []);
    return store.get(part);
  };
  globalThis.__mmMockSession = {
    fromPartition: (part) => ({
      cookies: {
        get: async (filter) => { lastGetFilter = filter; return getJar(part).map((c) => ({ ...c })); },
        set: async (details) => {
          if (setShouldFail) throw new Error("mock restore set failed");
          const jar = getJar(part).filter((c) => c.name !== details.name);
          jar.push({ ...details });
          store.set(part, jar);
        },
        flushStore: async () => {
          if (flushShouldFail) throw new Error("mock flush failed");
        },
      },
      clearStorageData: async () => {
        clearCalls += 1;
        if (clearShouldFail) throw new Error("mock clear failed");
        store.set(part, []);
      },
      flushStorageData: () => {},
    }),
  };

  const { mod, file } = await makeBlblMod("main");
  tmpFiles.push(file);

  const p = "persist:郭生一哔哩哔哩";
  const validCookies = [
    { name: "SESSDATA", value: "valid-sess", domain: ".bilibili.com", path: "/", secure: true, httpOnly: true },
    { name: "DedeUserID", value: "12345", domain: ".bilibili.com", path: "/", secure: true },
  ];

  // 3) SESSDATA + DedeUserID 必须同时存在
  store.set(p, [{ name: "SESSDATA", value: "only-sess", domain: ".bilibili.com", path: "/" }]);
  assert.equal(await mod.hasBilibiliSession(p), false);
  store.set(p, [{ name: "DedeUserID", value: "12345", domain: ".bilibili.com", path: "/" }]);
  assert.equal(await mod.hasBilibiliSession(p), false);
  store.set(p, validCookies.map((c) => ({ ...c })));
  assert.equal(await mod.hasBilibiliSession(p), true);

  // 4) 正常已登录（非 --force）直接返回 0 且不清空 Cookie
  clearCalls = 0;
  assert.equal(await mod.runBilibiliCliLogin({ partition: p, terminalQr: false, saveQrPngPath: "/tmp/q.png", timeoutMs: 1000, force: false }), 0);
  assert.equal(clearCalls, 0);

  // 5) 无可用二维码输出：--force 不得清理既有 Cookie
  clearCalls = 0;
  clearShouldFail = false;
  globalThis.__mmConnectFail = false;
  store.set(p, validCookies.map((c) => ({ ...c })));
  const rcNoQr = await mod.runBilibiliCliLogin({ partition: p, terminalQr: false, show: false, saveQrPngPath: null, timeoutMs: 1000, force: true });
  assert.equal(rcNoQr, 2);
  assert.equal(clearCalls, 0, "must NOT clear cookies when no QR output is available");
  assert.equal(await mod.hasBilibiliSession(p), true);

  // 6) 浏览器/初始化失败：--force 不得清理既有 Cookie
  clearCalls = 0;
  globalThis.__mmConnectFail = true;
  store.set(p, validCookies.map((c) => ({ ...c })));
  const rcInitFail = await mod.runBilibiliCliLogin({ partition: p, terminalQr: false, saveQrPngPath: "/tmp/q.png", timeoutMs: 1000, force: true });
  assert.notEqual(rcInitFail, 0);
  assert.equal(clearCalls, 0, "must NOT clear cookies before browser init succeeds");
  assert.equal(await mod.hasBilibiliSession(p), true);

  // 7) --force 清理失败：必须 fail-closed 返回非 0，不得把旧 Cookie 误判为新登录成功
  clearCalls = 0;
  globalThis.__mmConnectFail = false;
  clearShouldFail = true;
  store.set(p, validCookies.map((c) => ({ ...c })));
  const rcClearFail = await mod.runBilibiliCliLogin({ partition: p, terminalQr: false, saveQrPngPath: "/tmp/q.png", timeoutMs: 3000, force: true });
  assert.equal(rcClearFail, 1, "clear failure must return exit code 1");
  assert.equal(clearCalls, 1);
  assert.equal(await mod.hasBilibiliSession(p), true, "existing cookies remain intact on clear failure");

  // 8) --force 清理成功但等待超时：必须恢复原备份 Cookie
  clearCalls = 0;
  clearShouldFail = false;
  store.set(p, validCookies.map((c) => ({ ...c })));
  const rcTimeout = await mod.runBilibiliCliLogin({ partition: p, terminalQr: false, saveQrPngPath: "/tmp/q.png", timeoutMs: 120, force: true });
  assert.equal(rcTimeout, 3);
  assert.equal(clearCalls, 1);
  assert.equal(await mod.hasBilibiliSession(p), true, "--force timeout must restore backup cookies");

  // 9) 整分区备份与整分区清理范围一致（get({})），包含同分区其他域 Cookie
  const mixedCookies = [
    ...validCookies,
    { name: "OTHER_DOMAIN_CK", value: "keep-me", domain: ".passport.bilibili.com", path: "/", secure: true },
  ];
  store.set(p, mixedCookies.map((c) => ({ ...c })));
  const snap = await mod.snapshotBilibiliCookies(globalThis.__mmMockSession.fromPartition(p));
  assert.deepEqual(lastGetFilter, {}, "snapshot must query whole partition ({}) to match clearStorageData");
  assert.equal(snap.length, 3, "snapshot must retain all cookies in the partition");

  // 10) clearStorageData 成功后 flushStore 抛错：forceCleared 必须已置真并恢复旧会话
  clearCalls = 0;
  clearShouldFail = false;
  flushShouldFail = true;
  setShouldFail = false;
  store.set(p, mixedCookies.map((c) => ({ ...c })));
  const rcFlushFail = await mod.runBilibiliCliLogin({ partition: p, terminalQr: false, saveQrPngPath: "/tmp/q.png", timeoutMs: 2000, force: true });
  assert.equal(rcFlushFail, 1, "flushStore failure after clear must return exit code 1");
  assert.equal(clearCalls, 1);
  assert.equal(await mod.hasBilibiliSession(p), true, "cookies must be restored if flushStore fails after clearStorageData");
  assert.equal(store.get(p).length, 3, "non-member.bilibili.com cookie must also be restored");

  // 11) 恢复阶段失败：set 抛错时仍须安全退出（无未捕获异常）并返回非 0
  clearCalls = 0;
  clearShouldFail = false;
  flushShouldFail = false;
  setShouldFail = true;
  store.set(p, validCookies.map((c) => ({ ...c })));
  const rcRestoreFail = await mod.runBilibiliCliLogin({ partition: p, terminalQr: false, saveQrPngPath: "/tmp/q.png", timeoutMs: 100, force: true });
  assert.equal(rcRestoreFail, 3, "restore failure on timeout must still settle cleanly with exit code 3");

  console.log("test-blbl-cli-login.mjs PASSED (11/11 checks)");
} finally {
  for (const f of tmpFiles) {
    try { fs.unlinkSync(f); } catch (_) {}
  }
}

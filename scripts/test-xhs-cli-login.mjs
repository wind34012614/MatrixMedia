import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const sourcePath = path.join(repoRoot, "src/main/services/cliLogin/xhsCliLogin.js");
const rawSrc = fs.readFileSync(sourcePath, "utf8");
const loginStateSrc = fs.readFileSync(path.join(repoRoot, "src/shared/loginState.js"), "utf8");
const parseLoginSrc = fs.readFileSync(path.join(repoRoot, "src/main/cli/parseLoginArgs.js"), "utf8");

function loadLoginState() {
  const code = loginStateSrc.replace(/^export\s+/gm, "");
  const ctx = { moduleExports: null };
  vm.runInNewContext(
    `${code}\nmoduleExports = { XHS_LOGIN_COOKIE_NAMES, evaluateLoginCookies };`,
    ctx
  );
  return ctx.moduleExports;
}

function loadParseLoginArgs() {
  const code = parseLoginSrc.replace(/^export\s+/gm, "");
  const ctx = { console, moduleExports: null };
  vm.runInNewContext(`${code}\nmoduleExports = { parseLoginArgs, loginHelpText };`, ctx);
  return ctx.moduleExports;
}

const realLoginState = loadLoginState();
const { parseLoginArgs, loginHelpText } = loadParseLoginArgs();

// Strip external/electron imports and inject mocks so test runs with plain node
function loadWithMocks(mockState) {
  let code = rawSrc
    .replace(/^import\s+crypto\s+from\s+"crypto";\s*$/m, "")
    .replace(/^import\s+fs\s+from\s+"fs";\s*$/m, "")
    .replace(/^import\s+os\s+from\s+"os";\s*$/m, "")
    .replace(/^import\s+path\s+from\s+"path";\s*$/m, "")
    .replace(/^import\s+\{[^}]*\}\s+from\s+"electron";\s*$/m, "")
    .replace(/^import\s+pie\s+from\s+"puppeteer-in-electron";\s*$/m, "")
    .replace(/^import\s+puppeteerCore\s+from\s+"puppeteer-core";\s*$/m, "")
    .replace(/^import\s+\{[^}]*\}\s+from\s+"puppeteer-extra";\s*$/m, "")
    .replace(/^import\s+StealthPlugin\s+from\s+"puppeteer-extra-plugin-stealth";\s*$/m, "")
    .replace(/^import\s+ptConfig\s+from\s+"\.\.\/\.\.\/config\/ptConfig";\s*$/m, "")
    .replace(/^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/\.\.\/shared\/accountPartition\.js";\s*$/m, "")
    .replace(/^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/\.\.\/shared\/loginState\.js";\s*$/m, "")
    .replace(/^import\s+\{[^}]*\}\s+from\s+"\.\/qrBitmapToBlocks\.js";\s*$/m, "")
    .replace(/^import\s+\{[^}]*\}\s+from\s+"\.\/terminalQrQrcodeTerminal\.js";\s*$/m, "")
    .replace(/^import\s+\{[^}]*\}\s+from\s+"\.\/cliLoginQrRefresh\.js";\s*$/m, "");

  const prefix = `
    import crypto from "node:crypto";
    import fs from "node:fs";
    import os from "node:os";
    import path from "node:path";
    const {
      BrowserWindow, app, nativeImage, electronSession,
      pie, puppeteerCore, addExtra, StealthPlugin,
      ptConfig, canonicalAccountPartition,
      evaluateLoginCookies, XHS_LOGIN_COOKIE_NAMES,
      clearTerminalScreen, nativeImageToTerminalQrLines,
      tryDecodeQrPayloadFromNativeImage, renderQrPayloadWithQrcodeTerminal, writeLoginQrPngFile,
      CLI_LOGIN_QR_FIRST_DELAY_MS, CLI_LOGIN_QR_REFRESH_MS, cliLoginQrTerminalBlockWidth,
    } = globalThis.__XHS_MOCK__;
  `;
  const tmpFile = path.join(os.tmpdir(), `xhs-test-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  fs.writeFileSync(tmpFile, prefix + "\n" + code);
  globalThis.__XHS_MOCK__ = mockState;
  return import(tmpFile).finally(() => {
    try { fs.unlinkSync(tmpFile); } catch (_) {}
  });
}

function makeValidXhsCookies(suffix = "old", expOffsetSec = 3600) {
  const expirationDate = Math.floor(Date.now() / 1000) + expOffsetSec;
  return realLoginState.XHS_LOGIN_COOKIE_NAMES.map((name) => ({
    name,
    value: `synthetic_${name}_${suffix}`,
    domain: ".xiaohongshu.com",
    path: "/",
    secure: true,
    expirationDate,
  }));
}

function makeBaseMocks(overrides = {}) {
  const cookies = overrides.initialCookies
    ? overrides.initialCookies.map((c) => ({ ...c }))
    : [
        ...makeValidXhsCookies("old"),
        { name: "other_domain_cookie", value: "keep_me", domain: "creator.xiaohongshu.com", path: "/", secure: true },
      ];
  const calls = { clear: 0, flush: 0, flushStorage: 0, set: 0, restored: [] };
  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), "xhs-ud-"));

  const ses = {
    cookies: {
      async get(filter = {}) {
        if (filter && filter.url) {
          return cookies.filter((c) => c.domain.includes("xiaohongshu.com")).map((c) => ({ ...c }));
        }
        return cookies.map((c) => ({ ...c }));
      },
      async set(details) {
        calls.set += 1;
        if (overrides.failSet) throw new Error("SET_COOKIE_FAILED");
        const idx = cookies.findIndex((c) => c.name === details.name);
        if (idx >= 0) cookies[idx] = { ...details };
        else cookies.push({ ...details });
        calls.restored.push(details.name);
      },
      async flushStore() {
        calls.flush += 1;
        if (typeof overrides.onFlush === "function") return overrides.onFlush(calls.flush, cookies);
        if (overrides.failFlushAt && calls.flush === overrides.failFlushAt) {
          throw new Error("FLUSH_DISK_ERROR");
        }
      },
    },
    async clearStorageData() {
      calls.clear += 1;
      if (overrides.failClear) throw new Error("CLEAR_FAILED");
      cookies.length = 0;
    },
    async flushStorageData() {
      calls.flushStorage += 1;
      if (overrides.failFlushStorage) throw new Error("FLUSH_STORAGE_ERROR");
    },
  };

  class FakeWin {
    constructor() { this._handlers = {}; this.destroyed = false; this.webContents = { setUserAgent() {} }; }
    on(ev, fn) { this._handlers[ev] = fn; }
    removeAllListeners() { this._handlers = {}; }
    isDestroyed() { return this.destroyed; }
    close() { this.destroyed = true; }
    show() {}
    focus() {}
    async loadURL() {
      if (overrides.loadUrlError) throw overrides.loadUrlError;
      if (overrides.failLoadUrl) throw new Error("LOAD_URL_FAILED");
    }
  }

  return {
    cookies,
    calls,
    tmpUserData,
    BrowserWindow: FakeWin,
    app: { getPath: () => tmpUserData },
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 200 }) }) },
    electronSession: { fromPartition: () => ses },
    pie: {
      connect: async () => {
        if (overrides.failPieConnect) throw new Error("PIE_CONNECT_FAILED");
        return { disconnect() {} };
      },
      getPage: async () => ({ evaluate: async () => ({ kind: "none" }), screenshot: async () => Buffer.alloc(200) }),
    },
    puppeteerCore: {},
    addExtra: () => ({ use() {} }),
    StealthPlugin: () => ({}),
    ptConfig: { 小红书: { index: "https://creator.xiaohongshu.com/new/home", useragent: "UA" } },
    canonicalAccountPartition: (p) => (String(p).startsWith("persist:") ? p : `persist:${p}小红书`),
    evaluateLoginCookies: realLoginState.evaluateLoginCookies,
    XHS_LOGIN_COOKIE_NAMES: realLoginState.XHS_LOGIN_COOKIE_NAMES,
    clearTerminalScreen() {},
    nativeImageToTerminalQrLines: () => [],
    tryDecodeQrPayloadFromNativeImage: () => null,
    renderQrPayloadWithQrcodeTerminal: async () => "",
    writeLoginQrPngFile() {},
    CLI_LOGIN_QR_FIRST_DELAY_MS: 50000,
    CLI_LOGIN_QR_REFRESH_MS: 50000,
    cliLoginQrTerminalBlockWidth: () => 40,
  };
}

let passed = 0;
const test = async (name, fn) => {
  await fn();
  passed += 1;
  console.log(`PASS [${passed}] ${name}`);
};

const origLog = console.log;
const origErr = console.error;
const origWarn = console.warn;
async function runSilently(fn) {
  const logs = [];
  const errs = [];
  const warns = [];
  console.log = (...a) => logs.push(a.join(" "));
  console.error = (...a) => errs.push(a.join(" "));
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    const res = await fn();
    return { res, logs, errs, warns };
  } finally {
    console.log = origLog;
    console.error = origErr;
    console.warn = origWarn;
  }
}

// 1) Arg parsing aliases for Xiaohongshu
await test("parseLoginArgs accepts xhs, xiaohongshu, 小红书 aliases", async () => {
  for (const alias of ["xhs", "XHS", "xiaohongshu", "小红书"]) {
    const r = parseLoginArgs(["-p", alias, "--phone", "acct1"]);
    assert.equal(r.ok, true, `alias ${alias} should parse`);
    assert.equal(r.value.platform, "小红书");
    assert.equal(r.value.partition, "persist:acct1小红书");
    assert.equal(r.value.show, false);
    assert.equal(r.value.terminalQr, true);
  }
  const headless = parseLoginArgs(["-p", "xhs", "--phone", "1", "--puppeteer-headless"]);
  assert.equal(headless.ok, false);
  const png = parseLoginArgs(["-p", "xiaohongshu", "--phone", "1", "--save-qr-png", "/tmp/xhs-qr.png"]);
  assert.equal(png.ok, true);
  assert.equal(png.value.saveQrPng, "/tmp/xhs-qr.png");
  assert.ok(loginHelpText().includes("xhs"));
});

// 2) Session detection helper reuses shared/loginState.js rules
await test("hasXhsSession validates all required non-expired cookies", async () => {
  const m = makeBaseMocks({ initialCookies: makeValidXhsCookies("ok", 3600) });
  const mod = await loadWithMocks(m);
  assert.equal(await mod.hasXhsSession("persist:s1小红书"), true);

  const missingOne = makeValidXhsCookies("ok", 3600).slice(0, -1);
  const m2 = makeBaseMocks({ initialCookies: missingOne });
  const mod2 = await loadWithMocks(m2);
  assert.equal(await mod2.hasXhsSession("persist:s2小红书"), false);

  const expiredOne = makeValidXhsCookies("ok", 3600);
  expiredOne[0].expirationDate = Math.floor(Date.now() / 1000) - 10;
  const m3 = makeBaseMocks({ initialCookies: expiredOne });
  const mod3 = await loadWithMocks(m3);
  assert.equal(await mod3.hasXhsSession("persist:s3小红书"), false);
});

// 3) QR capture script structure, real selector priority & toggle exclusion
await test("XHS_QR_CAPTURE_SCRIPT prioritizes img.css-1lhmg90 and excludes 64x64 img.css-wemwzq", async () => {
  const m = makeBaseMocks();
  const mod = await loadWithMocks(m);
  assert.equal(typeof mod.XHS_QR_CAPTURE_SCRIPT, "string");
  assert.equal(typeof mod.XHS_SWITCH_TO_QR_SCRIPT, "string");
  assert.ok(mod.XHS_QR_CAPTURE_SCRIPT.indexOf("img.css-1lhmg90") < mod.XHS_QR_CAPTURE_SCRIPT.indexOf('img[alt="二维码"]'));
  assert.ok(mod.XHS_QR_CAPTURE_SCRIPT.includes("css-wemwzq"));
  assert.ok(mod.XHS_QR_CAPTURE_SCRIPT.includes("canvas"));
  assert.ok(mod.XHS_SWITCH_TO_QR_SCRIPT.includes("APP扫一扫登录"));
  assert.ok(mod.XHS_SWITCH_TO_QR_SCRIPT.includes("img.css-wemwzq"));
  assert.ok(mod.XHS_SWITCH_TO_QR_SCRIPT.includes("img.css-1lhmg90"));

  const toggleEl = {
    className: "css-wemwzq",
    currentSrc: "data:image/png;base64,dG9nZ2xl",
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 64, height: 64, right: 74, bottom: 74 }),
  };
  const largeToggleEl = {
    className: "css-wemwzq",
    currentSrc: "data:image/png;base64,bGFyZ2UtdG9nZ2xl",
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 120, height: 120, right: 130, bottom: 130 }),
  };
  const realQrEl = {
    className: "css-1lhmg90",
    currentSrc: "data:image/png;base64,cmVhbC1xcg==",
    getBoundingClientRect: () => ({ left: 100, top: 120, width: 160, height: 160, right: 260, bottom: 280 }),
  };

  // Only 64x64 toggle exists (phone login view) -> must return none
  const onlyToggleDoc = {
    querySelectorAll(sel) {
      if (sel === 'img[src^="data:image/"]') return [toggleEl, largeToggleEl];
      return [];
    },
  };
  assert.equal(vm.runInNewContext(mod.XHS_QR_CAPTURE_SCRIPT, { document: onlyToggleDoc }).kind, "none");

  // Both toggle and real 160x160 QR exist -> must capture real QR
  const bothDoc = {
    querySelectorAll(sel) {
      if (sel === "img.css-1lhmg90") return [realQrEl];
      if (sel === 'img[src^="data:image/"]') return [toggleEl, realQrEl];
      return [];
    },
  };
  const rReal = vm.runInNewContext(mod.XHS_QR_CAPTURE_SCRIPT, { document: bothDoc });
  assert.equal(rReal.kind, "dataUrl");
  assert.equal(rReal.base64, "cmVhbC1xcg==");

  // Empty DOM -> none
  const rEmpty = vm.runInNewContext(mod.XHS_QR_CAPTURE_SCRIPT, { document: { querySelector: () => null, querySelectorAll: () => [] } });
  assert.equal(rEmpty.kind, "none");

  // Switch script clicks toggle when on phone-login view
  let clicked = 0;
  const phoneDoc = {
    body: { innerText: "手机号登录" },
    querySelector(sel) {
      if (sel === "img.css-wemwzq") {
        return {
          getBoundingClientRect: () => ({ left: 10, top: 10, width: 64, height: 64, right: 74, bottom: 74 }),
          click() { clicked += 1; },
        };
      }
      return null;
    },
  };
  const sw1 = vm.runInNewContext(mod.XHS_SWITCH_TO_QR_SCRIPT, { document: phoneDoc });
  assert.equal(sw1.switched, true);
  assert.equal(clicked, 1);

  // Switch script does NOT click when QR view is already active
  const qrDoc = {
    body: { innerText: "APP扫一扫登录" },
    querySelector(sel) {
      if (sel === "img.css-1lhmg90") return realQrEl;
      if (sel === "img.css-wemwzq") return { getBoundingClientRect: () => ({ width: 64, height: 64, right: 74, bottom: 74 }), click() { clicked += 1; } };
      return null;
    },
  };
  const sw2 = vm.runInNewContext(mod.XHS_SWITCH_TO_QR_SCRIPT, { document: qrDoc });
  assert.equal(sw2.switched, false);
  assert.equal(clicked, 1);
});

// 4) isAbortedNavigationError helper
await test("isAbortedNavigationError recognizes ERR_ABORTED and errno -3", async () => {
  const m = makeBaseMocks();
  const mod = await loadWithMocks(m);
  assert.equal(mod.isAbortedNavigationError({ code: "ERR_ABORTED" }), true);
  assert.equal(mod.isAbortedNavigationError({ errno: -3 }), true);
  assert.equal(mod.isAbortedNavigationError(new Error("ERR_ABORTED (-3) loading")), true);
  assert.equal(mod.isAbortedNavigationError(new Error("ERR_CONNECTION_REFUSED")), false);
  assert.equal(mod.isAbortedNavigationError(null), false);
});

// 5) Normal already-logged-in short-circuit
await test("normal session skips login and returns 0", async () => {
  const m = makeBaseMocks();
  const mod = await loadWithMocks(m);
  const { res: code } = await runSilently(() =>
    mod.runXhsCliLogin({ partition: "persist:t1小红书", timeoutMs: 300, show: true })
  );
  assert.equal(code, 0);
  assert.equal(m.calls.clear, 0);
});

// 6) No QR output available -> returns 2, preserves old cookies
await test("no QR output aborts before clearing old session", async () => {
  const m = makeBaseMocks();
  const mod = await loadWithMocks(m);
  const { res: code } = await runSilently(() =>
    mod.runXhsCliLogin({ partition: "persist:t2小红书", timeoutMs: 300, show: false, terminalQr: false, saveQrPngPath: null, force: true })
  );
  assert.equal(code, 2);
  assert.equal(m.calls.clear, 0);
  assert.equal(m.cookies.length, 5);
});

// 7) Benign ERR_ABORTED (-3) redirect is ignored
await test("ERR_ABORTED (-3) during loadURL is ignored cleanly", async () => {
  const err = new Error("ERR_ABORTED (-3) loading");
  err.errno = -3;
  const m = makeBaseMocks({
    loadUrlError: err,
    onFlush(n, cookies) {
      if (n === 1) cookies.push(...makeValidXhsCookies("new", 7200));
    },
  });
  const mod = await loadWithMocks(m);
  const { res: code, warns } = await runSilently(() =>
    mod.runXhsCliLogin({ partition: "persist:t_abort小红书", timeoutMs: 5000, show: true, force: true })
  );
  assert.equal(code, 0);
  assert.ok(warns.some((w) => w.includes("ERR_ABORTED")));
});

// 8) Init failure preserves old cookies
await test("pie.connect init failure preserves old cookies", async () => {
  const m = makeBaseMocks({ failPieConnect: true });
  const mod = await loadWithMocks(m);
  const { res: code } = await runSilently(() =>
    mod.runXhsCliLogin({ partition: "persist:t3小红书", timeoutMs: 300, show: true, force: true })
  );
  assert.equal(code, 1);
  assert.equal(m.calls.clear, 0);
  assert.equal(m.cookies.length, 5);
});

// 9) clearStorageData failure preserves old cookies
await test("clearStorageData failure aborts without false success", async () => {
  const m = makeBaseMocks({ failClear: true });
  const mod = await loadWithMocks(m);
  const { res: code } = await runSilently(() =>
    mod.runXhsCliLogin({ partition: "persist:t4小红书", timeoutMs: 300, show: true, force: true })
  );
  assert.equal(code, 1);
  assert.equal(m.cookies.length, 5);
});

// 10) Whole-partition backup & rollback when flushStore fails right after clearStorageData
await test("clearStorageData ok then flushStore throws rolls back whole-partition cookies", async () => {
  const m = makeBaseMocks({ failFlushAt: 1 });
  const mod = await loadWithMocks(m);
  const { res: code } = await runSilently(() =>
    mod.runXhsCliLogin({ partition: "persist:t5小红书", timeoutMs: 300, show: true, force: true })
  );
  assert.equal(code, 1);
  assert.equal(m.calls.clear, 1);
  assert.equal(m.cookies.length, 5);
  assert.ok(m.cookies.some((c) => c.name === "other_domain_cookie"));
});

// 11) Restore failure keeps disk backup file
await test("restore failure logs warning and keeps disk backup file", async () => {
  const m = makeBaseMocks({ failFlushAt: 1, failSet: true });
  const mod = await loadWithMocks(m);
  const { res: code, errs } = await runSilently(() =>
    mod.runXhsCliLogin({ partition: "persist:t6小红书", timeoutMs: 300, show: true, force: true })
  );
  assert.equal(code, 1);
  const backupPath = mod.getBackupFilePath("persist:t6小红书", path.join(m.tmpUserData, "cli-login-backups"));
  assert.equal(fs.existsSync(backupPath), true);
  assert.ok(errs.some((e) => e.includes("恢复") || e.includes("磁盘备份")));
});

// 12) Disk backup helpers round-trip
await test("disk backup write/read/remove helpers work cleanly", async () => {
  const m = makeBaseMocks();
  const mod = await loadWithMocks(m);
  const bp = mod.getBackupFilePath("persist:acct小红书", m.tmpUserData);
  assert.ok(!bp.includes("persist:acct"), "backup filename must not leak raw partition name");
  mod.writeCookieBackupFile(bp, [{ name: "galaxy_creator_session_id", value: "synthetic" }]);
  const readBack = mod.readCookieBackupFile(bp);
  assert.equal(readBack.length, 1);
  assert.equal(readBack[0].name, "galaxy_creator_session_id");
  mod.removeCookieBackupFile(bp);
  assert.equal(mod.readCookieBackupFile(bp), null);
});

// 13) New login flushStore failure rejects success, exits non-zero, rolls back
await test("new login flushStore failure rejects success, exits non-zero, rolls back", async () => {
  let flushCalls = 0;
  const m = makeBaseMocks({
    onFlush(n, cookies) {
      flushCalls = n;
      if (n === 1) {
        cookies.push(...makeValidXhsCookies("new", 7200));
        return;
      }
      if (n === 2) {
        throw new Error("NEW_LOGIN_FLUSH_FAILED");
      }
    },
  });
  const mod = await loadWithMocks(m);
  const { res: code, logs, errs } = await runSilently(() =>
    mod.runXhsCliLogin({ partition: "persist:t8小红书", timeoutMs: 5000, show: true, force: true })
  );
  assert.equal(code, 1);
  assert.ok(!logs.some((l) => l.includes("登录成功")));
  assert.ok(errs.some((e) => e.includes("持久化失败")));
  assert.ok(flushCalls >= 2);
  assert.ok(m.cookies.some((c) => c.value.endsWith("_old")));
});

// 14) New login flushStorageData failure rejects success
await test("new login flushStorageData failure rejects success and exits non-zero", async () => {
  const m = makeBaseMocks({
    failFlushStorage: true,
    onFlush(n, cookies) {
      if (n === 1) cookies.push(...makeValidXhsCookies("new", 7200));
    },
  });
  const mod = await loadWithMocks(m);
  const { res: code, logs } = await runSilently(() =>
    mod.runXhsCliLogin({ partition: "persist:t9小红书", timeoutMs: 5000, show: true, force: true })
  );
  assert.equal(code, 1);
  assert.ok(!logs.some((l) => l.includes("登录成功")));
});

// 15) Successful new login verifies session, cleans backup, returns 0
await test("successful new login flush verifies session, cleans backup, returns 0", async () => {
  const m = makeBaseMocks({
    onFlush(n, cookies) {
      if (n === 1) cookies.push(...makeValidXhsCookies("new", 7200));
    },
  });
  const mod = await loadWithMocks(m);
  const { res: code, logs } = await runSilently(() =>
    mod.runXhsCliLogin({ partition: "persist:t10小红书", timeoutMs: 5000, show: true, force: true })
  );
  assert.equal(code, 0);
  assert.ok(logs.some((l) => l.includes("登录成功")));
  const backupPath = mod.getBackupFilePath("persist:t10小红书", path.join(m.tmpUserData, "cli-login-backups"));
  assert.equal(fs.existsSync(backupPath), false);
});

// 16) normalizeXhsPartition delegates to canonicalAccountPartition
await test("normalizeXhsPartition uses canonical partition helper", async () => {
  const m = makeBaseMocks();
  const mod = await loadWithMocks(m);
  assert.equal(mod.normalizeXhsPartition("acct"), "persist:acct小红书");
});

// 17) Post-flush missing session fails closed with exit code 1
await test("post-flush missing session fails closed with exit code 1", async () => {
  const m = makeBaseMocks({
    onFlush(n, cookies) {
      if (n === 1) cookies.push(...makeValidXhsCookies("temp", 7200));
      else if (n === 2) cookies.length = 0;
    },
  });
  const mod = await loadWithMocks(m);
  const { res: code, logs } = await runSilently(() =>
    mod.runXhsCliLogin({ partition: "persist:t13小红书", timeoutMs: 5000, show: true, force: true })
  );
  assert.equal(code, 1);
  assert.ok(!logs.some((l) => l.includes("登录成功")));
});

console.log(`ALL PASSED (${passed}/${passed} checks)`);

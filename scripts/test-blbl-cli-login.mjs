import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sourcePath = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../src/main/services/cliLogin/blblCliLogin.js"
);
const rawSrc = fs.readFileSync(sourcePath, "utf8");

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
      clearTerminalScreen, nativeImageToTerminalQrLines,
      tryDecodeQrPayloadFromNativeImage, renderQrPayloadWithQrcodeTerminal, writeLoginQrPngFile,
      CLI_LOGIN_QR_FIRST_DELAY_MS, CLI_LOGIN_QR_REFRESH_MS, cliLoginQrTerminalBlockWidth,
    } = globalThis.__BLBL_MOCK__;
  `;
  const tmpFile = path.join(os.tmpdir(), `blbl-test-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  fs.writeFileSync(tmpFile, prefix + "\n" + code);
  globalThis.__BLBL_MOCK__ = mockState;
  return import(tmpFile).finally(() => {
    try { fs.unlinkSync(tmpFile); } catch (_) {}
  });
}

function makeBaseMocks(overrides = {}) {
  const cookies = overrides.initialCookies
    ? overrides.initialCookies.map((c) => ({ ...c }))
    : [
        { name: "SESSDATA", value: "old_sess", domain: ".bilibili.com", path: "/", secure: true },
        { name: "DedeUserID", value: "12345", domain: ".bilibili.com", path: "/", secure: true },
        { name: "other_domain_cookie", value: "keep_me", domain: "passport.bilibili.com", path: "/", secure: true },
      ];
  const calls = { clear: 0, flush: 0, flushStorage: 0, set: 0, restored: [], logs: [], errors: [] };
  const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), "blbl-ud-"));

  const ses = {
    cookies: {
      async get(filter = {}) {
        if (filter && filter.url) {
          return cookies.filter((c) => c.domain.includes("bilibili.com")).map((c) => ({ ...c }));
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
    ptConfig: { 哔哩哔哩: { index: "https://member.bilibili.com/platform/home", useragent: "UA" } },
    canonicalAccountPartition: (p) => (String(p).startsWith("persist:") ? p : `persist:${p}哔哩哔哩`),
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

const rollbackOnly = process.argv.includes('--rollback-durability-only');
let passed = 0;
const test = async (name, fn) => {
  if (rollbackOnly && !name.startsWith('rollback durability:')) return;
  await fn();
  passed += 1;
  console.log(`PASS [${passed}] ${name}`);
};

const origLog = console.log;
const origErr = console.error;
async function runSilently(fn) {
  const logs = [];
  const errs = [];
  console.log = (...a) => logs.push(a.join(" "));
  console.error = (...a) => errs.push(a.join(" "));
  try {
    const res = await fn();
    return { res, logs, errs };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

// 1) Normal already-logged-in short-circuit
await test("normal session skips login and returns 0", async () => {
  const m = makeBaseMocks();
  const mod = await loadWithMocks(m);
  const code = await mod.runBilibiliCliLogin({ partition: "persist:t1哔哩哔哩", timeoutMs: 300, show: true });
  assert.equal(code, 0);
  assert.equal(m.calls.clear, 0);
});

// 2) No QR output available -> returns 2, preserves old cookies
await test("no QR output aborts before clearing old session", async () => {
  const m = makeBaseMocks();
  const mod = await loadWithMocks(m);
  const { res: code } = await runSilently(() =>
    mod.runBilibiliCliLogin({ partition: "persist:t2哔哩哔哩", timeoutMs: 300, show: false, terminalQr: false, saveQrPngPath: null, force: true })
  );
  assert.equal(code, 2);
  assert.equal(m.calls.clear, 0);
  assert.equal(m.cookies.length, 3);
});

// 3) Init failure (pie.connect throws) preserves old cookies
await test("pie.connect init failure preserves old cookies", async () => {
  const m = makeBaseMocks({ failPieConnect: true });
  const mod = await loadWithMocks(m);
  const { res: code } = await runSilently(() =>
    mod.runBilibiliCliLogin({ partition: "persist:t3哔哩哔哩", timeoutMs: 300, show: true, force: true })
  );
  assert.equal(code, 1);
  assert.equal(m.calls.clear, 0);
  assert.equal(m.cookies.length, 3);
});

// 4) clearStorageData failure preserves old cookies and does NOT succeed
await test("clearStorageData failure aborts without false success", async () => {
  const m = makeBaseMocks({ failClear: true });
  const mod = await loadWithMocks(m);
  const { res: code } = await runSilently(() =>
    mod.runBilibiliCliLogin({ partition: "persist:t4哔哩哔哩", timeoutMs: 300, show: true, force: true })
  );
  assert.equal(code, 1);
  assert.equal(m.cookies.length, 3);
});

// 5) Whole-partition backup & rollback when flushStore fails right after clearStorageData
await test("clearStorageData ok then flushStore throws rolls back whole-partition cookies", async () => {
  const m = makeBaseMocks({ failFlushAt: 1 });
  const mod = await loadWithMocks(m);
  const { res: code } = await runSilently(() =>
    mod.runBilibiliCliLogin({ partition: "persist:t5哔哩哔哩", timeoutMs: 300, show: true, force: true })
  );
  assert.equal(code, 1);
  assert.equal(m.calls.clear, 1);
  assert.equal(m.cookies.length, 3);
  assert.ok(m.cookies.some((c) => c.name === "other_domain_cookie"));
});

// 6) Restore failure keeps disk backup file for recovery
await test("restore failure logs warning and keeps disk backup file", async () => {
  const m = makeBaseMocks({ failFlushAt: 1, failSet: true });
  const mod = await loadWithMocks(m);
  const { res: code, errs } = await runSilently(() =>
    mod.runBilibiliCliLogin({ partition: "persist:t6哔哩哔哩", timeoutMs: 300, show: true, force: true })
  );
  assert.equal(code, 1);
  const backupPath = mod.getBackupFilePath("persist:t6哔哩哔哩", path.join(m.tmpUserData, "cli-login-backups"));
  assert.equal(fs.existsSync(backupPath), true);
  assert.ok(errs.some((e) => e.includes("恢复") || e.includes("磁盘备份")));
});

// 7) Disk backup helpers round-trip and mode/cleanup
await test("disk backup write/read/remove helpers work cleanly", async () => {
  const m = makeBaseMocks();
  const mod = await loadWithMocks(m);
  const bp = mod.getBackupFilePath("persist:acct哔哩哔哩", m.tmpUserData);
  assert.ok(!bp.includes("persist:acct"), "backup filename must not leak raw partition name");
  mod.writeCookieBackupFile(bp, [{ name: "SESSDATA", value: "v1" }]);
  const readBack = mod.readCookieBackupFile(bp);
  assert.equal(readBack.length, 1);
  assert.equal(readBack[0].name, "SESSDATA");
  mod.removeCookieBackupFile(bp);
  assert.equal(mod.readCookieBackupFile(bp), null);
});

// 8) CRITICAL Round 3: New login detected, then finish(0) flushStore THROWS -> MUST exit non-zero, NEVER log success, and rollback old cookies!
await test("new login flushStore failure rejects success, exits non-zero, rolls back", async () => {
  let flushCalls = 0;
  const m = makeBaseMocks({
    onFlush(n, cookies) {
      flushCalls = n;
      // flush #1 = after --force clear; succeed and simulate new login cookies arriving
      if (n === 1) {
        cookies.push(
          { name: "SESSDATA", value: "new_sess", domain: ".bilibili.com", path: "/", secure: true },
          { name: "DedeUserID", value: "99999", domain: ".bilibili.com", path: "/", secure: true }
        );
        return;
      }
      // flush #2 = finish(0) persistence -> THROW!
      if (n === 2) {
        throw new Error("NEW_LOGIN_FLUSH_FAILED");
      }
    },
  });
  const mod = await loadWithMocks(m);
  const { res: code, logs, errs } = await runSilently(() =>
    mod.runBilibiliCliLogin({ partition: "persist:t8哔哩哔哩", timeoutMs: 5000, show: true, force: true })
  );
  assert.equal(code, 1, "must NOT return 0 when new login flushStore fails");
  assert.ok(!logs.some((l) => l.includes("登录成功")), "must NOT print login success on persistence failure");
  assert.ok(errs.some((e) => e.includes("持久化失败")), "must report persistence failure");
  assert.ok(flushCalls >= 2);
  // Rolled back old cookies
  assert.ok(m.cookies.some((c) => c.name === "SESSDATA" && c.value === "old_sess"));
});

// 9) CRITICAL Round 3: New login detected, flushStorageData throws -> exits non-zero & never logs success
await test("new login flushStorageData failure rejects success and exits non-zero", async () => {
  const m = makeBaseMocks({
    failFlushStorage: true,
    onFlush(n, cookies) {
      if (n === 1) {
        cookies.push(
          { name: "SESSDATA", value: "new_sess", domain: ".bilibili.com", path: "/", secure: true },
          { name: "DedeUserID", value: "99999", domain: ".bilibili.com", path: "/", secure: true }
        );
      }
    },
  });
  const mod = await loadWithMocks(m);
  const { res: code, logs } = await runSilently(() =>
    mod.runBilibiliCliLogin({ partition: "persist:t9哔哩哔哩", timeoutMs: 5000, show: true, force: true })
  );
  assert.equal(code, 1);
  assert.ok(!logs.some((l) => l.includes("登录成功")));
});

// 10) CRITICAL Round 3: Successful new login flush + post-flush verify returns 0 and cleans backup file
await test("successful new login flush verifies session, cleans backup, returns 0", async () => {
  const m = makeBaseMocks({
    onFlush(n, cookies) {
      if (n === 1) {
        cookies.push(
          { name: "SESSDATA", value: "new_sess", domain: ".bilibili.com", path: "/", secure: true },
          { name: "DedeUserID", value: "99999", domain: ".bilibili.com", path: "/", secure: true }
        );
      }
    },
  });
  const mod = await loadWithMocks(m);
  const { res: code, logs } = await runSilently(() =>
    mod.runBilibiliCliLogin({ partition: "persist:t10哔哩哔哩", timeoutMs: 5000, show: true, force: true })
  );
  assert.equal(code, 0);
  assert.ok(logs.some((l) => l.includes("登录成功")));
  const backupPath = mod.getBackupFilePath("persist:t10哔哩哔哩", path.join(m.tmpUserData, "cli-login-backups"));
  assert.equal(fs.existsSync(backupPath), false, "backup file must be cleaned up after verified success");
});

// 11) snapshotBilibiliCookies returns whole-partition cookies
await test("snapshotBilibiliCookies captures all partition cookies", async () => {
  const m = makeBaseMocks();
  const mod = await loadWithMocks(m);
  const snap = await mod.snapshotBilibiliCookies(m.electronSession.fromPartition("persist:t11哔哩哔哩"));
  assert.equal(snap.length, 3);
});

// 12) normalizeBilibiliPartition delegates to canonicalAccountPartition
await test("normalizeBilibiliPartition uses canonical partition helper", async () => {
  const m = makeBaseMocks();
  const mod = await loadWithMocks(m);
  assert.equal(mod.normalizeBilibiliPartition("acct"), "persist:acct哔哩哔哩");
});

// 13) Post-flush verification fails when cookies disappear after flush -> exits non-zero
await test("post-flush missing session fails closed with exit code 1", async () => {
  const m = makeBaseMocks({
    onFlush(n, cookies) {
      if (n === 1) {
        cookies.push(
          { name: "SESSDATA", value: "temp", domain: ".bilibili.com", path: "/", secure: true },
          { name: "DedeUserID", value: "888", domain: ".bilibili.com", path: "/", secure: true }
        );
      } else if (n === 2) {
        // simulate disk persistence silently dropping session cookies
        cookies.length = 0;
      }
    },
  });
  const mod = await loadWithMocks(m);
  const { res: code, logs } = await runSilently(() =>
    mod.runBilibiliCliLogin({ partition: "persist:t13哔哩哔哩", timeoutMs: 5000, show: true, force: true })
  );
  assert.equal(code, 1);
  assert.ok(!logs.some((l) => l.includes("登录成功")));
});

for (const failure of ["cookie flush", "storage flush", "partial restore"]) {
  await test(`rollback durability: ${failure} retains recovery backup`, async () => {
    const m = makeBaseMocks({
      failFlushAt: failure === "cookie flush" ? 2 : undefined,
      failFlushStorage: failure === "storage flush",
      failSet: failure === "partial restore",
    });
    const partition = "persist:synthetic-rollback哔哩哔哩";
    try {
      const mod = await loadWithMocks(m);
      const { res: code, logs } = await runSilently(() =>
        mod.runBilibiliCliLogin({ partition, timeoutMs: 50, show: true, terminalQr: false, force: true })
      );
      assert.equal(code, 3);
      assert.equal(m.calls.clear, 1);
      assert.equal(m.calls.set, 3);
      assert.ok(!logs.some((line) => line.includes("登录成功")));
      const file = mod.getBackupFilePath(partition, path.join(m.tmpUserData, "cli-login-backups"));
      assert.equal(fs.existsSync(file), true);
      assert.equal(mod.readCookieBackupFile(file).length, 3);
    } finally {
      fs.rmSync(m.tmpUserData, { recursive: true, force: true });
    }
  });
}
if (rollbackOnly) assert.equal(passed, 3);
console.log(`ALL PASSED (${passed}/${passed} checks)`);

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sourcePath = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../src/main/services/sphAuthProbe.js"
);
const rawSrc = fs.readFileSync(sourcePath, "utf8");

async function loadModule() {
  const code = rawSrc
    .replace(/^import[\s\S]*?from\s+"electron";\s*$/m, "")
    .replace(/^import[\s\S]*?from\s+"\.\.\/\.\.\/shared\/loginState\.js";\s*$/m, "");
  const prefix = `
    const net = { request: () => { throw new Error("not used in unit tests"); } };
    const session = { fromPartition: () => ({}) };
    const SPH_AUTH_PROBE = { method: "POST", url: "https://channels.weixin.qq.com/cgi-bin/mmfinderassistant-bin/auth/auth_data", referer: "", body: "{}" };
    const isSphLoginUrl = (u) => /login|qrconnect/i.test(String(u || ""));
    const isSphSessionInvalid = (p) => [300330, 300333, 300334].includes(Number(p && p.errCode));
    const isSphSessionValid = (p) => Number(p && p.errCode) === 0;
    const sphInvalidReason = (c) => ({ 300330: "未登录", 300333: "登录已过期", 300334: "会话失效" }[c] || "");
  `;
  const tmpFile = path.join(os.tmpdir(), `sph-probe-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  fs.writeFileSync(tmpFile, prefix + "\n" + code);
  try {
    return await import(tmpFile);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch (_) {}
  }
}

const mod = await loadModule();

let groups = 0;
const test = (name, fn) => {
  fn();
  groups += 1;
  console.log(`PASS [${groups}] ${name}`);
};

test("valid errCode=0 returns valid", () => {
  const r = mod.classifySphHttpResponse({ statusCode: 200, contentType: "application/json", raw: '{"errCode":0}' });
  assert.equal(r.state, "valid");
  assert.equal(r.loggedIn, true);
});

test("explicit auth codes 300330/300333/300334 return expired", () => {
  for (const code of [300330, 300333, 300334]) {
    const r = mod.classifySphHttpResponse({ statusCode: 200, contentType: "application/json", raw: JSON.stringify({ errCode: code }) });
    assert.equal(r.state, "expired");
    assert.equal(r.errCode, code);
  }
});

test("5xx HTML and JSON stay unknown", () => {
  assert.equal(mod.classifySphHttpResponse({ statusCode: 502, contentType: "text/html", raw: "<html><body>502 请重新登录</body></html>" }).state, "unknown");
  assert.equal(mod.classifySphHttpResponse({ statusCode: 503, contentType: "application/json", raw: '{"errCode":0}' }).state, "unknown");
});

test("CRITICAL Round 3: 429 rate-limit HTML even with login wording stays unknown", () => {
  assert.equal(
    mod.classifySphHttpResponse({ statusCode: 429, contentType: "text/html", raw: "<html><body>Too Many Requests 登录已过期</body></html>" }).state,
    "unknown"
  );
});

test("CRITICAL Round 3: 408 timeout HTML stays unknown", () => {
  assert.equal(
    mod.classifySphHttpResponse({ statusCode: 408, contentType: "text/html", raw: "<html><body>Request Timeout 请先登录</body></html>" }).state,
    "unknown"
  );
});

test("CRITICAL Round 3: maintenance/help pages with isolated qrcode / 二维码 / 扫码 / 登录 / login stay unknown", () => {
  assert.equal(
    mod.classifySphHttpResponse({ statusCode: 200, contentType: "text/html", raw: "<html><body>Maintenance: scan qrcode for status updates</body></html>" }).state,
    "unknown"
  );
  assert.equal(
    mod.classifySphHttpResponse({ statusCode: 403, contentType: "text/html", raw: "<html><body>Access denied, 如有疑问请扫码查看二维码或点击登录帮助</body></html>" }).state,
    "unknown"
  );
  assert.equal(
    mod.classifySphHttpResponse({ statusCode: 200, contentType: "text/html", raw: "<html><body>User login documentation</body></html>" }).state,
    "unknown"
  );
});

test("confirmed login form / redirect / explicit auth-expiry wording return expired", () => {
  assert.equal(
    mod.classifySphHttpResponse({ statusCode: 200, contentType: "text/html", raw: '<html><body><form action="/login"><input type="password"/></form></body></html>' }).state,
    "expired"
  );
  assert.equal(
    mod.classifySphHttpResponse({ statusCode: 200, contentType: "text/html", raw: '<html><script>location.href="/cgi-bin/login"</script></html>' }).state,
    "expired"
  );
  assert.equal(
    mod.classifySphHttpResponse({ statusCode: 200, contentType: "text/html", raw: "<html><body>会话已失效，请重新登录</body></html>" }).state,
    "expired"
  );
});

test("generic network errors and non-HTML invalid JSON stay unknown", () => {
  assert.equal(mod.classifySphAuthPayload({ errMsg: "request failed" }).state, "unknown");
  assert.equal(mod.classifySphHttpResponse({ statusCode: 200, contentType: "text/plain", raw: "broken json" }).state, "unknown");
});

console.log(`ALL PASSED (${groups}/${groups} groups)`);

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const probePath = path.join(__dirname, "../src/main/services/sphAuthProbe.js");
const src = fs.readFileSync(probePath, "utf8");

// Strict read-only invariant
assert.ok(!/recoverSphLoginBackup|cookies\.set|cookies\.remove|clearStorageData/.test(src), "probe must be strictly read-only");

const stripped = src
  .replace(/import \{ net, session \} from "electron";/, "const net = null, session = null;")
  .replace(/import \{[\s\S]*?\} from "\.\.\/\.\.\/shared\/loginState\.js";/, `
    const SPH_AUTH_PROBE = { method: "POST", url: "https://channels.weixin.qq.com/test", referer: "https://channels.weixin.qq.com/", body: "{}" };
    const isSphLoginUrl = (u) => /login/i.test(String(u || ""));
    const isSphSessionInvalid = (p) => [300330, 300333, 300334].includes(Number(p?.errCode ?? p?.errcode));
    const isSphSessionValid = (p) => Number(p?.errCode ?? p?.errcode) === 0;
    const sphInvalidReason = (c) => ({ 300330: "会话失效(300330)", 300333: "会话失效(300333)", 300334: "会话失效(300334)" }[c] || "");
  `);

const tmpMod = path.join("/tmp", `test-sph-auth-probe-${Date.now()}.mjs`);
fs.writeFileSync(tmpMod, stripped, "utf8");
const mod = await import(tmpMod);

try {
  // 1) valid
  assert.equal(mod.classifySphAuthPayload({ errCode: 0 }).state, "valid");
  assert.equal(mod.classifySphHttpResponse({ statusCode: 200, contentType: "application/json", raw: '{"errCode":0}' }).state, "valid");

  // 2) expired on all 3 explicit codes 300330, 300333, 300334
  for (const code of [300330, 300333, 300334]) {
    const r = mod.classifySphAuthPayload({ errCode: code });
    assert.equal(r.state, "expired", `expected expired for ${code}`);
    assert.equal(r.ok, true);
    assert.equal(r.loggedIn, false);
    assert.equal(r.errCode, code);
  }

  // 3) expired ONLY on confirmed login-page HTML structure / explicit phrase
  assert.equal(mod.classifySphHttpResponse({ statusCode: 200, contentType: "text/html; charset=utf-8", raw: "<!DOCTYPE html><html><title>微信登录</title></html>" }).state, "expired");
  assert.equal(mod.classifySphHttpResponse({ statusCode: 200, contentType: "text/html", raw: '<!DOCTYPE html><html><div class="login-box">扫码登录</div></html>' }).state, "expired");

  // 4) unknown on non-login 401/403 HTML AND 200 HTML with generic "login" wording or maintenance text
  assert.equal(mod.classifySphHttpResponse({ statusCode: 401, contentType: "text/html", raw: "<!DOCTYPE html><html>unauthorized</html>" }).state, "unknown");
  assert.equal(mod.classifySphHttpResponse({ statusCode: 403, contentType: "text/html", raw: "<!DOCTYPE html><html><body>Access denied by risk control</body></html>" }).state, "unknown");
  assert.equal(mod.classifySphHttpResponse({ statusCode: 200, contentType: "text/html; charset=utf-8", raw: "<!DOCTYPE html><html><body>Service maintenance</body></html>" }).state, "unknown");
  assert.equal(mod.classifySphHttpResponse({ statusCode: 200, contentType: "text/html; charset=utf-8", raw: "<!DOCTYPE html><html><footer>contact login support</footer></html>" }).state, "unknown");

  // 5) unknown on ALL 5xx (502/503/504 HTML AND 5xx JSON, even if JSON looks like 0 or 300330!)
  for (const gw of [502, 503, 504]) {
    const r = mod.classifySphHttpResponse({ statusCode: gw, contentType: "text/html; charset=utf-8", raw: `<!DOCTYPE html><html><title>${gw} Bad Gateway</title></html>` });
    assert.equal(r.state, "unknown", `expected unknown for HTTP ${gw} gateway HTML`);
    assert.equal(r.ok, false);
  }
  assert.equal(mod.classifySphHttpResponse({ statusCode: 500, contentType: "application/json", raw: '{"errCode":0}' }).state, "unknown");
  assert.equal(mod.classifySphHttpResponse({ statusCode: 503, contentType: "application/json", raw: '{"errCode":300330}' }).state, "unknown");
  assert.equal(mod.classifySphHttpResponse({ statusCode: 502, contentType: "application/json", raw: '{"errMsg":"bad gateway"}' }).state, "unknown");

  // 6) unknown on request failed / timeout / non-HTML malformed JSON / unknown errCode
  assert.equal(mod.classifySphAuthPayload({ errMsg: "fans_trend: request failed" }).state, "unknown");
  assert.equal(mod.classifySphAuthPayload({ errMsg: "request timeout" }).state, "unknown");
  assert.equal(mod.classifySphAuthPayload({ errCode: 999999, errMsg: "temporary error" }).state, "unknown");
  assert.equal(mod.classifySphHttpResponse({ statusCode: 200, contentType: "application/json", raw: "{bad json" }).state, "unknown");

  console.log("test-sph-auth-probe-3state.mjs PASSED (6/6 groups)");
} finally {
  try { fs.unlinkSync(tmpMod); } catch (_) {}
}

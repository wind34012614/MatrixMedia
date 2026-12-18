import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const adaptersPath = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../src/main/services/dataStats/adapters.js"
);
const adaptersSrc = fs.readFileSync(adaptersPath, "utf8");
const m = adaptersSrc.match(/const FETCH_HELPER = `([\s\S]*?)`;\s*\nconst ADAPTERS/);
assert.ok(m, "FETCH_HELPER block must exist in dataStats/adapters.js");
const FETCH_HELPER = new Function("return `" + m[1] + "`;")();

function makeParser(status, contentType, body) {
  const fn = new Function(
    "fetch",
    "location",
    `${FETCH_HELPER}\nreturn __parseJsonResponse({ status: ${status}, headers: { get: () => ${JSON.stringify(contentType)} }, text: async () => ${JSON.stringify(body)} }, "https://channels.weixin.qq.com/api/test");`
  );
  return fn(() => {}, { href: "https://channels.weixin.qq.com/platform" });
}

// Mirrors Hub #153/#155 auth-expired HTML keyword detection
function hubIsHtmlResp(msg) {
  const s = String(msg || "").toLowerCase();
  return s.includes("<!doctype") || s.includes("unexpected token '<'") || s.includes("<html");
}

let groups = 0;
const test = async (name, fn) => {
  await fn();
  groups += 1;
  console.log(`PASS [${groups}] ${name}`);
};

await test("valid JSON parses cleanly", async () => {
  const res = await makeParser(200, "application/json", '{"errCode":0,"data":{"ok":true}}');
  assert.equal(res.status, 200);
  assert.equal(res.json.errCode, 0);
});

await test("non-HTML malformed JSON throws INVALID_JSON_RESPONSE without HTML markers", async () => {
  await assert.rejects(
    () => makeParser(200, "application/json", "not json at all"),
    (err) => err.code === "INVALID_JSON_RESPONSE" && !hubIsHtmlResp(err.message)
  );
});

await test("502 gateway HTML throws UPSTREAM_GATEWAY_HTML (not auth expired)", async () => {
  await assert.rejects(
    () => makeParser(502, "text/html", "<html><body>502 Bad Gateway 请先登录</body></html>"),
    (err) => err.code === "UPSTREAM_GATEWAY_HTML" && !hubIsHtmlResp(err.message)
  );
});

await test("429 rate-limit HTML throws UPSTREAM_RATE_LIMITED_HTML even with login wording", async () => {
  await assert.rejects(
    () => makeParser(429, "text/html", "<html><body>Too Many Requests 登录已过期</body></html>"),
    (err) => err.code === "UPSTREAM_RATE_LIMITED_HTML" && !hubIsHtmlResp(err.message)
  );
});

await test("CRITICAL Round 3: 403 maintenance page containing isolated 'qrcode' is non-auth", async () => {
  await assert.rejects(
    () => makeParser(403, "text/html", "<html><body>Service maintenance, scan qrcode for help desk</body></html>"),
    (err) => err.code === "UPSTREAM_NON_JSON_PAGE" && !hubIsHtmlResp(err.message)
  );
});

await test("CRITICAL Round 3: 200 maintenance/help page containing 二维码 / 扫码 / 登录 is non-auth", async () => {
  await assert.rejects(
    () => makeParser(200, "text/html", "<html><body>系统维护中，如有疑问请扫码关注公众号二维码，登录后查看帮助</body></html>"),
    (err) => err.code === "UPSTREAM_NON_JSON_PAGE" && !hubIsHtmlResp(err.message)
  );
});

await test("confirmed login form / password input throws UPSTREAM_HTML_RESPONSE for Hub", async () => {
  await assert.rejects(
    () => makeParser(200, "text/html", '<html><body><form action="/login"><input type="password"/></form></body></html>'),
    (err) => err.code === "UPSTREAM_HTML_RESPONSE" && hubIsHtmlResp(err.message)
  );
});

await test("HTTP 401 HTML throws UPSTREAM_HTML_RESPONSE for Hub", async () => {
  await assert.rejects(
    () => makeParser(401, "text/html", "<html><body>Unauthorized</body></html>"),
    (err) => err.code === "UPSTREAM_HTML_RESPONSE" && hubIsHtmlResp(err.message)
  );
});

await test("confirmed auth-expiry wording (请重新登录 / 登录已过期) throws UPSTREAM_HTML_RESPONSE", async () => {
  await assert.rejects(
    () => makeParser(200, "text/html", "<html><body>会话已失效，请重新登录</body></html>"),
    (err) => err.code === "UPSTREAM_HTML_RESPONSE" && hubIsHtmlResp(err.message)
  );
});

await test("confirmed login redirect script throws UPSTREAM_HTML_RESPONSE", async () => {
  await assert.rejects(
    () => makeParser(200, "text/html", '<html><script>location.href="/cgi-bin/login"</script></html>'),
    (err) => err.code === "UPSTREAM_HTML_RESPONSE" && hubIsHtmlResp(err.message)
  );
});

await test("408 timeout HTML throws UPSTREAM_TIMEOUT_HTML even with login wording (aligned with #5)", async () => {
  await assert.rejects(
    () => makeParser(408, "text/html", "<html><body>408 Request Timeout 请重新登录</body></html>"),
    (err) => err.code === "UPSTREAM_TIMEOUT_HTML" && !hubIsHtmlResp(err.message)
  );
});

console.log(`ALL PASSED (${groups}/${groups} groups)`);

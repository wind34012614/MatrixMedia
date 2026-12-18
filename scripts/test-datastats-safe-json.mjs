import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const adaptersPath = path.join(__dirname, "../src/main/services/dataStats/adapters.js");
const src = fs.readFileSync(adaptersPath, "utf8");
const m = src.match(/const FETCH_HELPER = `([\s\S]*?)`;/);
assert.ok(m, "FETCH_HELPER template literal not found in adapters.js");

const makeRunner = (mockRes) => {
  const ctx = {
    location: { href: "https://member.bilibili.com/platform" },
    fetch: async () => mockRes,
    URL,
  };
  const code = `(async () => { ${m[1]}; return { get: __get, post: __post }; })()`;
  return vm.runInNewContext(code, ctx);
};

const mkRes = (status, contentType, body) => ({
  status,
  headers: { get: (k) => (k.toLowerCase() === "content-type" ? contentType : "") },
  text: async () => body,
});

// 1) 200 valid JSON -> normal return
{
  const { get } = await makeRunner(mkRes(200, "application/json", '{"code":0,"data":{"ok":true}}'));
  const r = await get("/x/web-interface/nav?token=secret123");
  assert.equal(r.status, 200);
  assert.equal(r.json.code, 0);
}

// 2) 200 <!DOCTYPE html>... -> UPSTREAM_HTML_RESPONSE (no body/query/cookie leaked, Hub #153/#155 HTML marker present)
{
  const { get } = await makeRunner(mkRes(200, "text/html; charset=utf-8", "<!DOCTYPE html><html><title>扫码登录</title>SECRET_COOKIE=abc</html>"));
  await assert.rejects(
    () => get("/x/web-interface/nav?sessdata=TOPSECRET"),
    (err) => {
      assert.equal(err.code, "UPSTREAM_HTML_RESPONSE");
      assert.equal(err.status, 200);
      assert.ok(err.message.toLowerCase().includes("<html"), "compatible with Hub #153/#155 HTML detector");
      assert.ok(!err.message.includes("TOPSECRET"), "must not leak query string");
      assert.ok(!err.message.includes("SECRET_COOKIE"), "must not leak HTML body");
      return true;
    }
  );
}

const hubIsHtmlResp = (msg) => {
  const lower = String(msg || "").toLowerCase();
  return ["<!doctype", "unexpected token '<'", "<html"].some((k) => lower.includes(k));
};

// 3a) Confirmed login HTML (401 or explicit login-page structure) -> UPSTREAM_HTML_RESPONSE (Hub treats as auth/HTML)
{
  const { get } = await makeRunner(mkRes(403, "text/html", "<html><body>请重新登录</body></html>"));
  await assert.rejects(
    () => get("/api/profile"),
    (err) => {
      assert.equal(err.code, "UPSTREAM_HTML_RESPONSE");
      assert.equal(err.status, 403);
      assert.equal(hubIsHtmlResp(err.message), true);
      return true;
    }
  );
}
{
  const { get } = await makeRunner(mkRes(401, "text/html", "<html>unauthorized</html>"));
  await assert.rejects(
    () => get("/api/auth"),
    (err) => {
      assert.equal(err.code, "UPSTREAM_HTML_RESPONSE");
      assert.equal(err.status, 401);
      assert.equal(hubIsHtmlResp(err.message), true);
      return true;
    }
  );
}

// 3b) HTTP 429 rate-limit HTML -> UPSTREAM_RATE_LIMITED_HTML (Hub MUST NOT treat as auth expiry)
{
  const { get } = await makeRunner(mkRes(429, "text/html", "<html><title>Too Many Requests</title></html>"));
  await assert.rejects(
    () => get("/api/stats"),
    (err) => {
      assert.equal(err.code, "UPSTREAM_RATE_LIMITED_HTML");
      assert.equal(err.status, 429);
      assert.equal(hubIsHtmlResp(err.message), false, "429 HTML must NOT match Hub auth/HTML expired detector");
      return true;
    }
  );
}

// 3c) HTTP 200 maintenance / non-login HTML -> UPSTREAM_NON_JSON_PAGE (Hub MUST NOT treat as auth expiry)
{
  const { get } = await makeRunner(mkRes(200, "text/html", "<html><body>System Maintenance</body></html>"));
  await assert.rejects(
    () => get("/api/maintenance"),
    (err) => {
      assert.equal(err.code, "UPSTREAM_NON_JSON_PAGE");
      assert.equal(err.status, 200);
      assert.equal(hubIsHtmlResp(err.message), false, "200 maintenance HTML must NOT match Hub auth/HTML expired detector");
      return true;
    }
  );
}

// 4) 502 / 504 Bad Gateway HTML -> UPSTREAM_GATEWAY_HTML (must NOT trigger Hub #153/#155 <html expired-auth match!)
for (const gwStatus of [502, 504]) {
  const { get } = await makeRunner(mkRes(gwStatus, "text/html", `<html><title>${gwStatus} Bad Gateway</title></html>`));
  await assert.rejects(
    () => get("/api/stats"),
    (err) => {
      assert.equal(err.code, "UPSTREAM_GATEWAY_HTML");
      assert.equal(err.status, gwStatus);
      const lower = err.message.toLowerCase();
      assert.ok(!lower.includes("<html"), "gateway error must not include <html keyword");
      assert.ok(!lower.includes("<!doctype"), "gateway error must not include <!doctype keyword");
      assert.ok(!lower.includes("<title>"), "must not leak gateway HTML body");
      return true;
    }
  );
}

// 5) Truncated JSON / 500 plain text -> INVALID_JSON_RESPONSE
{
  const { get } = await makeRunner(mkRes(200, "application/json", '{"code":0,"data":'));
  await assert.rejects(
    () => get("/api/broken"),
    (err) => {
      assert.equal(err.code, "INVALID_JSON_RESPONSE");
      assert.equal(err.status, 200);
      return true;
    }
  );
}
{
  const { get } = await makeRunner(mkRes(500, "text/plain", "Internal Server Error"));
  await assert.rejects(
    () => get("/api/err500"),
    (err) => {
      assert.equal(err.code, "INVALID_JSON_RESPONSE");
      assert.equal(err.status, 500);
      return true;
    }
  );
}

// 6) 403 valid JSON -> normal return { status: 403, json }
{
  const { post } = await makeRunner(mkRes(403, "application/json", '{"code":-101,"message":"not login"}'));
  const r = await post("/api/check", { a: 1 });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, -101);
}

console.log("test-datastats-safe-json.mjs PASSED (8/8 groups)");

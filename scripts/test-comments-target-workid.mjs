import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { COMMENTS_ADAPTERS } = require("../src/main/services/comments/adapters.js");

const cliPath = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../src/main/cli/runCommentsCli.js"
);
const cliSrc = fs.readFileSync(cliPath, "utf8");

async function loadCli(mocks) {
  let code = cliSrc
    .replace(/^import[\s\S]*?from\s+"\.\.\/services\/comments\/collector\.js";\s*$/m, "")
    .replace(/^import[\s\S]*?from\s+"\.\.\/services\/comments\/store\.js";\s*$/m, "")
    .replace(/^import[\s\S]*?from\s+"\.\.\/services\/dataStats\/store\.js";\s*$/m, "")
    .replace(/^import[\s\S]*?from\s+"\.\.\/services\/accountLookup\.js";\s*$/m, "")
    .replace(/^import\s+fs\s+from\s+"fs";\s*$/m, 'import fs from "node:fs";');
  const prefix = `
    const { probeAccount, collectComments, replyComments, store, statsStore, resolveTaskPartition } = globalThis.__CMT_MOCK__;
  `;
  const tmpFile = path.join(os.tmpdir(), `cmt-cli-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  fs.writeFileSync(tmpFile, prefix + "\n" + code);
  globalThis.__CMT_MOCK__ = mocks;
  return import(tmpFile).finally(() => {
    try { fs.unlinkSync(tmpFile); } catch (_) {}
  });
}

function runScript(script, globals = {}) {
  const keys = Object.keys(globals);
  const vals = keys.map((k) => globals[k]);
  return new Function(...keys, `return (${script})`)(...vals);
}

let groups = 0;
const test = async (name, fn) => {
  await fn();
  groups += 1;
  console.log(`PASS [${groups}] ${name}`);
};

const origLog = console.log;
async function runSilently(fn) {
  const out = [];
  console.log = (...a) => out.push(a.join(" "));
  try {
    const code = await fn();
    return { code, json: out.length ? JSON.parse(out[out.length - 1]) : null };
  } finally {
    console.log = origLog;
  }
}

function makeCliMocks(resultData) {
  const writes = [];
  const metas = [];
  return {
    writes,
    metas,
    mocks: {
      probeAccount: async () => ({}),
      replyComments: async () => ({ results: [] }),
      collectComments: async () => resultData,
      resolveTaskPartition: ({ phone, pt }) => `persist:${phone}${pt}`,
      statsStore: { readWorks: () => ({ works: [] }) },
      store: {
        writeLatest: (p, pt, payload) => writes.push({ p, pt, payload }),
        writeMeta: (p, pt, meta) => metas.push({ p, pt, meta }),
        appendReplyLog: () => "",
      },
    },
  };
}

// 1) WeChat Channels: legitimate explicit empty array data.comment: [] -> valid 0 comments & writes cache
await test("SPH valid empty data.comment: [] succeeds and writes cache", async () => {
  const script = COMMENTS_ADAPTERS.视频号.collectScript({ work: "1234567890123456789" });
  const res = await runScript(script, {
    setTimeout: (fn) => setTimeout(fn, 0),
    fetch: async (url) => ({
      status: 200,
      text: async () =>
        url.includes("post_list")
          ? JSON.stringify({
              errCode: 0,
              data: { list: [{ objectId: "1234567890123456789", exportId: "export_abc", desc: { description: "t" }, commentCount: 0 }], continueFlag: 0, lastBuff: "" },
            })
          : JSON.stringify({ errCode: 0, data: { comment: [], continueFlag: 0, lastBuff: "" } }),
    }),
  });
  assert.equal(res.extra.request_failed, undefined);
  assert.equal(res.extra.malformed_response, undefined);
  assert.equal(res.comments.length, 0);

  const cm = makeCliMocks({ comments: res.comments, collectedAt: Date.now(), extra: res.extra });
  const mod = await loadCli(cm.mocks);
  const { code, json } = await runSilently(() => mod.runCommentsCli({ action: "list", platform: "视频号", phone: "acct", work: "1234567890123456789" }));
  assert.equal(code, 0);
  assert.equal(json.success, true);
  assert.equal(cm.writes.length, 1, "valid explicit [] must be allowed to write cache");
});

// 2) CRITICAL Round 3: SPH errCode:0 with MISSING data.comment -> MALFORMED_RESPONSE, exit 1, MUST NOT overwrite cache
await test("SPH errCode:0 missing data.comment fails with MALFORMED_RESPONSE and keeps old cache", async () => {
  const script = COMMENTS_ADAPTERS.视频号.collectScript({ work: "1234567890123456789" });
  const res = await runScript(script, {
    setTimeout: (fn) => setTimeout(fn, 0),
    fetch: async (url) => ({
      status: 200,
      text: async () =>
        url.includes("post_list")
          ? JSON.stringify({
              errCode: 0,
              data: { list: [{ objectId: "1234567890123456789", exportId: "export_abc", desc: { description: "t" }, commentCount: 2 }], continueFlag: 0, lastBuff: "" },
            })
          : JSON.stringify({ errCode: 0, data: { continueFlag: 0, lastBuff: "" } }),
    }),
  });
  assert.equal(res.extra.request_failed, true);
  assert.equal(res.extra.malformed_response, true);

  const cm = makeCliMocks({ comments: res.comments, collectedAt: Date.now(), extra: res.extra });
  const mod = await loadCli(cm.mocks);
  const { code, json } = await runSilently(() => mod.runCommentsCli({ action: "list", platform: "视频号", phone: "acct", work: "1234567890123456789" }));
  assert.equal(code, 1);
  assert.equal(json.code, "MALFORMED_RESPONSE");
  assert.equal(cm.writes.length, 0, "MUST NOT overwrite existing valid cache on missing data.comment");
});

// 3) CRITICAL Round 3: SPH full-list path where post_list fails -> REQUEST_FAILED, exit 1, MUST NOT overwrite cache
await test("SPH full-list post_list non-zero errCode fails with REQUEST_FAILED and keeps old cache", async () => {
  const script = COMMENTS_ADAPTERS.视频号.collectScript({});
  const res = await runScript(script, {
    setTimeout: (fn) => setTimeout(fn, 0),
    fetch: async () => ({
      status: 200,
      text: async () => JSON.stringify({ errCode: 50001, errMsg: "server busy", data: {} }),
    }),
  });
  assert.equal(res.extra.request_failed, true);
  assert.equal(res.extra.failed_stage, "post_list");

  const cm = makeCliMocks({ comments: res.comments, collectedAt: Date.now(), extra: res.extra });
  const mod = await loadCli(cm.mocks);
  const { code, json } = await runSilently(() => mod.runCommentsCli({ action: "list", platform: "视频号", phone: "acct" }));
  assert.equal(code, 1);
  assert.equal(json.code, "REQUEST_FAILED");
  assert.equal(cm.writes.length, 0, "MUST NOT overwrite existing valid cache when post_list fails");
});

// 4) SPH post_list hit then comment_list non-zero errCode -> REQUEST_FAILED, keeps old cache
await test("SPH comment_list non-zero errCode after post_list hit preserves cache", async () => {
  const script = COMMENTS_ADAPTERS.视频号.collectScript({ work: "export_abc" });
  const res = await runScript(script, {
    setTimeout: (fn) => setTimeout(fn, 0),
    fetch: async (url) => ({
      status: 200,
      text: async () =>
        url.includes("post_list")
          ? JSON.stringify({
              errCode: 0,
              data: { list: [{ objectId: "1234567890123456789", exportId: "export_abc", desc: { description: "demo" }, commentCount: 1 }], continueFlag: 0, lastBuff: "" },
            })
          : JSON.stringify({ errCode: -1, errMsg: "comment failed", data: {} }),
    }),
  });
  assert.equal(res.extra.request_failed, true);
  assert.equal(res.extra.failed_err_code, -1);

  const cm = makeCliMocks({ comments: res.comments, collectedAt: Date.now(), extra: res.extra });
  const mod = await loadCli(cm.mocks);
  const { code, json } = await runSilently(() => mod.runCommentsCli({ action: "list", platform: "视频号", phone: "acct", work: "export_abc" }));
  assert.equal(code, 1);
  assert.equal(json.code, "REQUEST_FAILED");
  assert.equal(cm.writes.length, 0);
});

// 5) Douyin: missing/null comments field -> MALFORMED_RESPONSE, preserves cache
await test("Douyin missing/null comments array flags MALFORMED_RESPONSE and preserves cache", async () => {
  const script = COMMENTS_ADAPTERS.抖音.collectScript({ work: "7451234567890123457" });
  const res = await runScript(script, {
    setTimeout: (fn) => setTimeout(fn, 0),
    window: {
      __mmSniffed: [{ url: "https://creator.douyin.com/web/api/comment/list/select/", json: { status_code: 0, comments: null } }],
      scrollTo() {},
    },
    document: { documentElement: { scrollHeight: 100 }, querySelectorAll: () => [], title: "t", body: { innerText: "" } },
    location: { href: "https://creator.douyin.com/creator-micro/interactive/comment" },
  });
  assert.equal(res.extra.request_failed, true);
  assert.equal(res.extra.malformed_response, true);

  const cm = makeCliMocks({ comments: res.comments, collectedAt: Date.now(), extra: res.extra });
  const mod = await loadCli(cm.mocks);
  const { code, json } = await runSilently(() => mod.runCommentsCli({ action: "list", platform: "抖音", phone: "acct", work: "7451234567890123457" }));
  assert.equal(code, 1);
  assert.equal(json.code, "MALFORMED_RESPONSE");
  assert.equal(cm.writes.length, 0);
});

// 6) Douyin: target workId string preserved without JS 19-digit precision loss
await test("Douyin preserves 19-digit workId as string and filters accurately", async () => {
  const target = "7451234567890123457";
  const other = "7451234567890123458";
  const script = COMMENTS_ADAPTERS.抖音.collectScript({ work: target });
  const res = await runScript(script, {
    setTimeout: (fn) => setTimeout(fn, 0),
    window: {
      __mmSniffed: [
        {
          url: "https://creator.douyin.com/web/api/comment/list/select/",
          json: {
            status_code: 0,
            comments: [
              { cid: "c1", aweme_id: target, text: "hit", user: { nickname: "u1", uid: "1" }, create_time: 1700000000, digg_count: 1 },
              { cid: "c2", aweme_id: other, text: "miss", user: { nickname: "u2", uid: "2" }, create_time: 1700000001, digg_count: 2 },
            ],
          },
        },
      ],
      scrollTo() {},
    },
    document: { documentElement: { scrollHeight: 100 }, querySelectorAll: () => [], title: "t", body: { innerText: "" } },
    location: { href: "https://creator.douyin.com/creator-micro/interactive/comment" },
  });
  assert.equal(res.comments.length, 1);
  assert.equal(res.comments[0].workId, target);
  assert.equal(res.extra.targetMode, "id");
  assert.equal(res.extra.request_failed, undefined);
});

// 7) SPH: explicit missing numeric fields stay null (not coerced to 0)
await test("SPH keeps missing numeric fields as null instead of 0", async () => {
  const script = COMMENTS_ADAPTERS.视频号.collectScript({ work: "1234567890123456789" });
  const res = await runScript(script, {
    setTimeout: (fn) => setTimeout(fn, 0),
    fetch: async (url) => ({
      status: 200,
      text: async () =>
        url.includes("post_list")
          ? JSON.stringify({
              errCode: 0,
              data: { list: [{ objectId: "1234567890123456789", exportId: "export_abc", desc: { description: "t" } }], continueFlag: 0, lastBuff: "" },
            })
          : JSON.stringify({
              errCode: 0,
              data: { comment: [{ commentId: "cm1", content: "hi" }], continueFlag: 0, lastBuff: "" },
            }),
    }),
  });
  assert.equal(res.comments.length, 1);
  assert.equal(res.comments[0].likeCount, null);
  assert.equal(res.comments[0].createTime, null);
  assert.equal(res.comments[0].status, null);
});

// 8) Round 4: post_list continueFlag=true with missing/empty lastBuff -> MALFORMED_RESPONSE, preserves cache
await test("SPH post_list continueFlag=true with empty lastBuff fails closed and preserves cache", async () => {
  const script = COMMENTS_ADAPTERS.视频号.collectScript({});
  const res = await runScript(script, {
    setTimeout: (fn) => setTimeout(fn, 0),
    fetch: async () => ({
      status: 200,
      text: async () => JSON.stringify({
        errCode: 0,
        data: { list: [{ objectId: "1234567890123456789", exportId: "export_abc", desc: { description: "t" }, commentCount: 1 }], continueFlag: true, lastBuff: "" },
      }),
    }),
  });
  assert.equal(res.extra.request_failed, true);
  assert.equal(res.extra.malformed_response, true);
  assert.equal(res.extra.failed_stage, "post_list");

  const cm = makeCliMocks({ comments: res.comments, collectedAt: Date.now(), extra: res.extra });
  const mod = await loadCli(cm.mocks);
  const { code, json } = await runSilently(() => mod.runCommentsCli({ action: "list", platform: "视频号", phone: "acct" }));
  assert.equal(code, 1);
  assert.equal(json.code, "MALFORMED_RESPONSE");
  assert.equal(cm.writes.length, 0, "MUST NOT overwrite existing valid cache on incomplete post_list pagination");
});

// 9) Round 4: post_list repeated cursor -> MALFORMED_RESPONSE, preserves cache
await test("SPH post_list repeated lastBuff cursor fails closed and preserves cache", async () => {
  const script = COMMENTS_ADAPTERS.视频号.collectScript({});
  const res = await runScript(script, {
    setTimeout: (fn) => setTimeout(fn, 0),
    fetch: async () => ({
      status: 200,
      text: async () => JSON.stringify({
        errCode: 0,
        data: { list: [{ objectId: "1234567890123456789", exportId: "export_abc", desc: { description: "t" }, commentCount: 1 }], continueFlag: 1, lastBuff: "same_cursor" },
      }),
    }),
  });
  assert.equal(res.extra.request_failed, true);
  assert.equal(res.extra.malformed_response, true);
  assert.equal(res.extra.failed_stage, "post_list");

  const cm = makeCliMocks({ comments: res.comments, collectedAt: Date.now(), extra: res.extra });
  const mod = await loadCli(cm.mocks);
  const { code, json } = await runSilently(() => mod.runCommentsCli({ action: "list", platform: "视频号", phone: "acct" }));
  assert.equal(code, 1);
  assert.equal(json.code, "MALFORMED_RESPONSE");
  assert.equal(cm.writes.length, 0, "MUST NOT overwrite existing valid cache on repeated post_list cursor");
});

// 10) Round 4: comment_list continueFlag=true with missing/empty lastBuff -> MALFORMED_RESPONSE, preserves cache
await test("SPH comment_list continueFlag=true with empty lastBuff fails closed and preserves cache", async () => {
  const script = COMMENTS_ADAPTERS.视频号.collectScript({ work: "1234567890123456789" });
  const res = await runScript(script, {
    setTimeout: (fn) => setTimeout(fn, 0),
    fetch: async (url) => ({
      status: 200,
      text: async () =>
        url.includes("post_list")
          ? JSON.stringify({
              errCode: 0,
              data: { list: [{ objectId: "1234567890123456789", exportId: "export_abc", desc: { description: "t" }, commentCount: 2 }], continueFlag: 0, lastBuff: "" },
            })
          : JSON.stringify({
              errCode: 0,
              data: { comment: [{ commentId: "cm1", content: "hi" }], continueFlag: true, lastBuff: "" },
            }),
    }),
  });
  assert.equal(res.extra.request_failed, true);
  assert.equal(res.extra.malformed_response, true);
  assert.equal(res.extra.failed_stage, "comment_list");

  const cm = makeCliMocks({ comments: res.comments, collectedAt: Date.now(), extra: res.extra });
  const mod = await loadCli(cm.mocks);
  const { code, json } = await runSilently(() => mod.runCommentsCli({ action: "list", platform: "视频号", phone: "acct", work: "1234567890123456789" }));
  assert.equal(code, 1);
  assert.equal(json.code, "MALFORMED_RESPONSE");
  assert.equal(cm.writes.length, 0);
});

// 11) Round 4: comment_list repeated cursor -> MALFORMED_RESPONSE, preserves cache
await test("SPH comment_list repeated lastBuff cursor fails closed and preserves cache", async () => {
  const script = COMMENTS_ADAPTERS.视频号.collectScript({ work: "1234567890123456789" });
  const res = await runScript(script, {
    setTimeout: (fn) => setTimeout(fn, 0),
    fetch: async (url) => ({
      status: 200,
      text: async () =>
        url.includes("post_list")
          ? JSON.stringify({
              errCode: 0,
              data: { list: [{ objectId: "1234567890123456789", exportId: "export_abc", desc: { description: "t" }, commentCount: 2 }], continueFlag: 0, lastBuff: "" },
            })
          : JSON.stringify({
              errCode: 0,
              data: { comment: [{ commentId: "cm1", content: "hi" }], continueFlag: 1, lastBuff: "stuck_cursor" },
            }),
    }),
  });
  assert.equal(res.extra.request_failed, true);
  assert.equal(res.extra.malformed_response, true);
  assert.equal(res.extra.failed_stage, "comment_list");

  const cm = makeCliMocks({ comments: res.comments, collectedAt: Date.now(), extra: res.extra });
  const mod = await loadCli(cm.mocks);
  const { code, json } = await runSilently(() => mod.runCommentsCli({ action: "list", platform: "视频号", phone: "acct", work: "1234567890123456789" }));
  assert.equal(code, 1);
  assert.equal(json.code, "MALFORMED_RESPONSE");
  assert.equal(cm.writes.length, 0);
});

console.log(`ALL PASSED (${groups}/${groups} groups)`);

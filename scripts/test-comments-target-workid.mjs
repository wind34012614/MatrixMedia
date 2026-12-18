import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");
const { COMMENTS_ADAPTERS } = require(path.join(root, "src/main/services/comments/adapters.js"));

// Helper to run runCommentsCli.js with mocked collector & store
const cliSrc = fs.readFileSync(path.join(root, "src/main/cli/runCommentsCli.js"), "utf8");
const makeCliMod = async (collectorImpl, storeImpl) => {
  globalThis.__mmCommentsCollector = collectorImpl;
  globalThis.__mmCommentsStore = storeImpl;
  const patched = cliSrc
    .replace(/import \{[\s\S]*?\} from "\.\.\/services\/comments\/collector\.js";/, "const { probeAccount, collectComments, replyComments } = globalThis.__mmCommentsCollector;")
    .replace(/import store from "\.\.\/services\/comments\/store\.js";/, "const store = globalThis.__mmCommentsStore;")
    .replace(/import statsStore from "\.\.\/services\/dataStats\/store\.js";/, "const statsStore = { readWorks: () => ({ works: [{ workId: '7412345678901234567', title: '养身小技巧合集' }] }) };")
    .replace(/import \{ resolveTaskPartition \} from "\.\.\/services\/accountLookup\.js";/, "const resolveTaskPartition = () => 'persist:mockAccount抖音';");
  const f = path.join("/tmp", `test-run-comments-cli-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  fs.writeFileSync(f, patched, "utf8");
  const mod = await import(f);
  return { mod, file: f };
};

const tmpFiles = [];
try {
  // 1) Douyin 19-digit ID exact match & mismatch (no leak)
  const target19 = "7412345678901234567";
  const other19 = "7412345678901234568";
  const dyCtx = {
    window: {
      scrollTo() {},
      __mmSniffed: [
        {
          url: "https://creator.douyin.com/web/api/comment/list/select/",
          json: {
            comments: [
              { cid: "c1", aweme_id: other19, text: "other", user: { nickname: "A", uid: "u1" }, create_time: 1700000001, digg_count: 1, status: 1 },
              { cid: "c2", aweme_id: target19, text: "target", user: { nickname: "B", uid: "u2" }, create_time: 1700000002, digg_count: 3, status: 1 },
            ],
          },
        },
      ],
    },
    document: { documentElement: { scrollHeight: 100 }, querySelectorAll: () => [], title: "t", body: { innerText: "" } },
    location: { href: "https://creator.douyin.com/" },
    setTimeout: (fn) => fn(),
  };
  const dyMatch = await vm.runInNewContext(COMMENTS_ADAPTERS.抖音.collectScript({ work: target19, limit: 50 }), dyCtx);
  assert.equal(dyMatch.comments.length, 1);
  assert.equal(dyMatch.comments[0].workId, target19);
  assert.equal(dyMatch.extra.target_not_matched, undefined);

  const dyMiss = await vm.runInNewContext(COMMENTS_ADAPTERS.抖音.collectScript({ work: "7499999999999999999", limit: 50 }), dyCtx);
  assert.equal(dyMiss.comments.length, 0);
  assert.equal(dyMiss.extra.target_not_matched, true);

  // 2) Fuzzy title matching preserved for --work
  const dyTitleRes = await vm.runInNewContext(COMMENTS_ADAPTERS.抖音.collectScript({ work: "养身小技巧", limit: 50 }), dyCtx);
  assert.equal(dyTitleRes.comments.length, 2, "title query must not be filtered out by aweme_id equality");
  assert.equal(dyTitleRes.extra.targetMode, "title");

  // 3) WeChat Channels: match by exportId returning objectId -> survives CLI filter without becoming empty; missing numerics -> null
  const sphObjectId = "1420000000000000123";
  const sphExportId = "export/UzFfAgtgekIEAQAAAAAA";
  const sphCtx = {
    fetch: async (url) => {
      if (url.includes("/post/post_list")) {
        return {
          status: 200,
          text: async () => JSON.stringify({
            errCode: 0,
            data: {
              continueFlag: 0,
              list: [
                { objectId: sphObjectId, exportId: sphExportId, desc: { description: "测试视频标题" } },
              ],
            },
          }),
        };
      }
      return {
        status: 200,
        text: async () => JSON.stringify({
          errCode: 0,
          data: {
            continueFlag: 0,
            comment: [{ commentId: "cm1", content: "nice", nickname: "u" }],
          },
        }),
      };
    },
    setTimeout: (fn) => fn(),
  };
  const sphRes = await vm.runInNewContext(COMMENTS_ADAPTERS.视频号.collectScript({ work: sphExportId, limit: 50 }), sphCtx);
  assert.equal(sphRes.comments.length, 1);
  assert.equal(sphRes.comments[0].objectId, sphObjectId);
  assert.equal(sphRes.comments[0].exportId, sphExportId);
  assert.equal(sphRes.comments[0].createTime, null);
  assert.equal(sphRes.comments[0].likeCount, null);
  assert.equal(sphRes.comments[0].status, null);

  // 4) End-to-end CLI check: exportId match survives CLI post-filter AND mismatch does NOT overwrite valid cache
  let writeLatestCalls = 0;
  let lastMeta = null;
  const mockStore = {
    writeLatest: () => { writeLatestCalls += 1; },
    writeMeta: (_g, _p, meta) => { lastMeta = meta; },
  };
  const { mod: cliModOk, file: f1 } = await makeCliMod({ collectComments: async () => ({ ...sphRes, collectedAt: 1700000000000 }) }, mockStore);
  tmpFiles.push(f1);
  const rcOk = await cliModOk.runCommentsCli({ action: "list", platform: "视频号", phone: "mock", work: sphExportId, limit: 50 });
  assert.equal(rcOk, 0);
  assert.equal(writeLatestCalls, 1, "matched exportId must pass CLI filter and write cache");

  writeLatestCalls = 0;
  lastMeta = null;
  const { mod: cliModMiss, file: f2 } = await makeCliMod({ collectComments: async () => ({ ...dyMiss, collectedAt: 1700000000000 }) }, mockStore);
  tmpFiles.push(f2);
  const rcMiss = await cliModMiss.runCommentsCli({ action: "list", platform: "抖音", phone: "mock", work: "7499999999999999999", limit: 50 });
  assert.equal(rcMiss, 1);
  assert.equal(writeLatestCalls, 0, "target_not_matched must NEVER overwrite existing valid cache");
  assert.ok(lastMeta && lastMeta.lastError && !lastMeta.lastCollectAt, "only lastAttemptAt/lastError updated on mismatch");

  // 5) WeChat Channels hit-then-fail: post_list matches work, then comment_list returns non-zero errCode -> CLI exits 1 (REQUEST_FAILED) and MUST NOT overwrite valid cache
  const sphFailCtx = {
    fetch: async (url) => {
      if (url.includes("/post/post_list")) {
        return {
          status: 200,
          text: async () => JSON.stringify({
            errCode: 0,
            data: {
              continueFlag: 0,
              list: [{ objectId: sphObjectId, exportId: sphExportId, desc: { description: "命中作品" } }],
            },
          }),
        };
      }
      return {
        status: 200,
        text: async () => JSON.stringify({ errCode: -1, errMsg: "comment upstream error" }),
      };
    },
    setTimeout: (fn) => fn(),
  };
  const sphFailRes = await vm.runInNewContext(COMMENTS_ADAPTERS.视频号.collectScript({ work: sphExportId, limit: 50 }), sphFailCtx);
  assert.equal(sphFailRes.comments.length, 0);
  assert.equal(sphFailRes.extra.targetMatchedInFeeds, true);
  assert.equal(sphFailRes.extra.request_failed, true);
  assert.equal(sphFailRes.extra.failed_err_code, -1);

  writeLatestCalls = 0;
  lastMeta = null;
  const { mod: cliModHitFail, file: f3 } = await makeCliMod({ collectComments: async () => ({ ...sphFailRes, collectedAt: 1700000000000 }) }, mockStore);
  tmpFiles.push(f3);
  const rcHitFail = await cliModHitFail.runCommentsCli({ action: "list", platform: "视频号", phone: "mock", work: sphExportId, limit: 50 });
  assert.equal(rcHitFail, 1, "hit-then-fail must exit non-zero");
  assert.equal(writeLatestCalls, 0, "hit-then-fail must NEVER overwrite existing valid cache");
  assert.ok(lastMeta && lastMeta.lastError && !lastMeta.lastCollectAt, "only lastAttemptAt/lastError updated on request failure");

  // 6) Succeeded with 0 comments: post_list matches work, comment_list returns errCode 0 with [] -> CLI exits 0 and writes cache
  const sphZeroCtx = {
    fetch: async (url) => {
      if (url.includes("/post/post_list")) {
        return {
          status: 200,
          text: async () => JSON.stringify({
            errCode: 0,
            data: {
              continueFlag: 0,
              list: [{ objectId: sphObjectId, exportId: sphExportId, desc: { description: "零评论作品" } }],
            },
          }),
        };
      }
      return {
        status: 200,
        text: async () => JSON.stringify({ errCode: 0, data: { continueFlag: 0, comment: [] } }),
      };
    },
    setTimeout: (fn) => fn(),
  };
  const sphZeroRes = await vm.runInNewContext(COMMENTS_ADAPTERS.视频号.collectScript({ work: sphExportId, limit: 50 }), sphZeroCtx);
  assert.equal(sphZeroRes.extra.request_failed, undefined);
  writeLatestCalls = 0;
  const { mod: cliModZero, file: f4 } = await makeCliMod({ collectComments: async () => ({ ...sphZeroRes, collectedAt: 1700000000000 }) }, mockStore);
  tmpFiles.push(f4);
  const rcZero = await cliModZero.runCommentsCli({ action: "list", platform: "视频号", phone: "mock", work: sphExportId, limit: 50 });
  assert.equal(rcZero, 0, "valid 0-comment response must succeed");
  assert.equal(writeLatestCalls, 1, "valid 0-comment response must write cache");

  console.log("test-comments-target-workid.mjs PASSED (6/6 groups)");
} finally {
  for (const f of tmpFiles) {
    try { fs.unlinkSync(f); } catch (_) {}
  }
}

import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const probe = require("./probe-douyin-note-metrics.js");

const SAMPLE_WORK_ID = "7412345678901234567";
const SAMPLE_PART = "persist:sampleAccount抖音";

// 1) Unverified partition/account fails closed (no fabricated fallback partition!)
assert.throws(
  () => probe.resolvePartitionFromArgs({ phone: "sampleAccount" }, () => ""),
  /UNVERIFIED_ACCOUNT_PARTITION/
);
assert.throws(
  () => probe.resolvePartitionFromArgs({ phone: "sampleAccount" }, () => "persist:wrongPlatform"),
  /UNVERIFIED_ACCOUNT_PARTITION/
);
assert.throws(
  () => probe.resolvePartitionFromArgs({ partition: "bad-partition" }),
  /UNVERIFIED_PARTITION/
);
assert.throws(
  () => probe.resolvePartitionFromArgs({ partition: SAMPLE_PART }),
  /UNVERIFIED_PARTITION_OWNERSHIP/,
  "format-only --partition without ownership resolver must fail closed"
);
assert.equal(
  probe.resolvePartitionFromArgs({ partition: SAMPLE_PART }, () => SAMPLE_PART),
  SAMPLE_PART
);
assert.throws(
  () => probe.resolvePartitionFromArgs({}),
  /MISSING_ACCOUNT_SELECTOR/
);
assert.equal(
  probe.resolvePartitionFromArgs({ phone: "sampleAccount" }, () => SAMPLE_PART),
  SAMPLE_PART
);

// 2) Sanitized report: strictly redacted, zero raw workId / partition / dynamic path / cookie / token / query
const report = probe.buildSanitizedReport({
  workId: SAMPLE_WORK_ID,
  partitionVerified: true,
  observedAt: "2026-12-17T21:00:00-08:00",
  sniffedResponses: [
    {
      url: `https://creator.douyin.com/api/note/stats/${SAMPLE_WORK_ID}/550e8400-e29b-41d4-a716-446655440000/abcdef0123456789abcdef?token=SECRET_TOK&cookie=SECRET_CK`,
      json: {
        data: {
          avg_play_duration: 12.3,
          avg_image_count: 4.5,
          cover_ctr: 0.18,
          cookie: "SECRET_CK",
          x_secsdk_csrf_token: "SECRET_TOK",
        },
      },
    },
  ],
});

const serialized = JSON.stringify(report);
assert.ok(!serialized.includes(SAMPLE_WORK_ID), "must NOT leak raw 19-digit workId");
assert.ok(!serialized.includes("sampleAccount"), "must NOT leak raw account/partition name");
assert.ok(!serialized.includes("SECRET_TOK"), "must NOT leak token or query string");
assert.ok(!serialized.includes("SECRET_CK"), "must NOT leak cookie");
const dataSlice = JSON.stringify({
  candidateFields: report.candidateFields,
  verifiedMetrics: report.verifiedMetrics,
  matchedApiPaths: report.matchedApiPaths,
});
assert.ok(!dataSlice.includes("avg_play_duration"), "must exclude avg_play_duration from metrics/paths");
assert.ok(!serialized.includes("avg_play_duration"), "must exclude avg_play_duration from report");

// 3) candidateFields separated from verifiedMetrics (all null until verified)
assert.equal(report.workIdPresent, true);
assert.equal(report.workIdLength, 19);
assert.equal(report.partitionVerified, true);
assert.ok(report.matchedApiPaths.includes("/api/note/stats/:id/:uuid/:hash"), "dynamic numeric, uuid, and hash segments must be redacted");
assert.ok(!serialized.includes("550e8400-e29b-41d4-a716-446655440000"), "must NOT leak UUID");
assert.ok(!serialized.includes("abcdef0123456789abcdef"), "must NOT leak hex hash");
assert.equal(report.candidateFields.avgImagesViewed.foundKey, "avg_image_count");
assert.equal(report.candidateFields.coverClickRate.foundKey, "cover_ctr");
assert.equal(report.candidateFields.swipeAwayRate, null);
for (const val of Object.values(report.verifiedMetrics)) {
  assert.equal(val, null, "verifiedMetrics must stay null until source-verified");
}

console.log("test-probe-douyin-note-metrics.mjs PASSED (4/4 groups)");

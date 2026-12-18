import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const probe = require("../scripts/probe-douyin-note-metrics.js");

let groups = 0;
const test = (name, fn) => {
  fn();
  groups += 1;
  console.log(`PASS [${groups}] ${name}`);
};

test("workId preserved as decimal string (no 19-digit precision loss)", () => {
  const id = "7451234567890123457";
  assert.equal(probe.validateWorkId(id), id);
  assert.throws(() => probe.validateWorkId("abc123"), /INVALID_WORK_ID/);
  assert.throws(() => probe.validateWorkId(""), /INVALID_WORK_ID/);
});

test("sanitizePathname redacts numeric IDs, UUIDs, hex hashes, and long tokens", () => {
  assert.equal(
    probe.sanitizePathname("https://creator.douyin.com/api/item/7451234567890123457/stats?token=secret"),
    "/api/item/:id/stats"
  );
  assert.equal(
    probe.sanitizePathname("/v1/a1b2c3d4-e5f6-7890-abcd-ef1234567890/detail"),
    "/v1/:uuid/detail"
  );
  assert.equal(
    probe.sanitizePathname("/asset/abcdef0123456789/meta"),
    "/asset/:hash/meta"
  );
  assert.equal(
    probe.sanitizePathname("/session/AbCdEfGhIjKlMnOpQrStUvWxYz1234/check"),
    "/session/:token/check"
  );
});

test("resolvePartitionFromArgs fails closed when account record is missing (never synthesizes fallback)", () => {
  // Format-only --partition without lookup helper fails closed
  assert.throws(
    () => probe.resolvePartitionFromArgs({ partition: "persist:demo抖音" }),
    /ACCOUNT_LOOKUP_UNAVAILABLE|UNVERIFIED_ACCOUNT_RECORD/
  );
  // --phone when findAccountRecordFlexible returns null MUST fail closed (never synthesize persist:<phone>抖音!)
  assert.throws(
    () =>
      probe.resolvePartitionFromArgs(
        { phone: "nonexistent-group" },
        {
          findAccountRecord: () => null,
          buildAccountPartition: (rec, pt) => `persist:${rec.accountKey}${pt}`,
        }
      ),
    /UNVERIFIED_ACCOUNT_RECORD/
  );
  // Mismatched --partition vs matched account record MUST fail closed
  assert.throws(
    () =>
      probe.resolvePartitionFromArgs(
        { phone: "demo", partition: "persist:wrong抖音" },
        {
          findAccountRecord: () => ({ accountKey: "realKey", phone: "demo", pt: "抖音" }),
          buildAccountPartition: (rec, pt) => `persist:${rec.accountKey}${pt}`,
        }
      ),
    /UNVERIFIED_PARTITION_OWNERSHIP/
  );
  // Matched real record + matching partition succeeds
  const ok = probe.resolvePartitionFromArgs(
    { phone: "demo", partition: "persist:realKey抖音" },
    {
      findAccountRecord: () => ({ accountKey: "realKey", phone: "demo", pt: "抖音" }),
      buildAccountPartition: (rec, pt) => `persist:${rec.accountKey}${pt}`,
    }
  );
  assert.equal(ok, "persist:realKey抖音");
});

test("verifyUserDataBinding enforces exact trusted Electron userData directory match", () => {
  const realDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-ud-real-"));
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-ud-other-"));
  try {
    assert.equal(probe.verifyUserDataBinding(realDir, realDir), path.resolve(realDir));
    assert.throws(() => probe.verifyUserDataBinding(realDir, ""), /UNVERIFIED_USER_DATA_DIR/);
    assert.throws(() => probe.verifyUserDataBinding(realDir, otherDir), /UNVERIFIED_USER_DATA_DIR/);
    assert.throws(
      () => probe.verifyUserDataBinding(path.join(realDir, "missing"), path.join(realDir, "missing")),
      /UNVERIFIED_USER_DATA_DIR/
    );
  } finally {
    fs.rmSync(realDir, { recursive: true, force: true });
    fs.rmSync(otherDir, { recursive: true, force: true });
  }
});

test("buildSanitizedReport emits ONLY fixed allowlisted fields (no raw dynamic JSON keys or jsonPaths)", () => {
  const report = probe.buildSanitizedReport({
    workId: "7451234567890123457",
    partitionVerified: true,
    sniffedResponses: [
      {
        url: "https://creator.douyin.com/janus/item/7451234567890123457/detail?foo=bar",
        json: {
          custom_avg_image_view_7451234567890123457: 3.2,
          avg_play_duration: 12.5,
          auth_token: "SHOULD_NOT_LEAK",
        },
      },
    ],
  });
  const text = JSON.stringify(report);
  assert.ok(!text.includes("7451234567890123457"), "raw 19-digit workId must not appear");
  assert.ok(!text.includes("custom_avg_image_view_"), "raw dynamic JSON key must not appear");
  assert.ok(!text.includes("avg_play_duration"), "excluded key must not appear");
  assert.ok(!text.includes("SHOULD_NOT_LEAK"), "secret token must not appear");
  assert.equal(report.candidateFields.avgImagesViewed.sourceRule, "pattern:avgImagesViewed");
  assert.equal(report.candidateFields.avgImagesViewed.foundKey, undefined);
  assert.equal(report.candidateFields.avgImagesViewed.jsonPath, undefined);
  assert.equal(report.verifiedMetrics.avgImagesViewed, null);
});

console.log(`ALL PASSED (${groups}/${groups} groups)`);

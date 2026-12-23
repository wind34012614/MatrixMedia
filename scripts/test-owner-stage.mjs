import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareOwnerStage, recordUnverifiedStage } from "../src/main/services/ownerStage.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "mm-owner-stage-"));
try {
  const configured = new Map();
  const app = { setPath: (name, dest) => configured.set(name, dest) };
  assert.throws(() => prepareOwnerStage(app, root, ["publish"]));
  assert.throws(() => prepareOwnerStage(app, root, ["owner-stage-login", "--force"]));
  assert.equal(configured.size, 0);
  const stage = prepareOwnerStage(app, root, ["owner-stage-login"]);
  assert.equal(stage.partition, "persist:ownercandidate抖音");
  for (const key of ["userData", "sessionData", "documents", "logs"]) {
    assert.equal(configured.get(key), path.join(root, key));
    assert.equal(fs.statSync(configured.get(key)).mode & 0o777, 0o700);
  }
  recordUnverifiedStage(stage.marker);
  assert.equal(JSON.parse(fs.readFileSync(stage.marker, "utf8")).state, "candidate_unverified");
  assert.throws(() => recordUnverifiedStage(stage.marker));
  assert.throws(() => prepareOwnerStage(app, root, ["owner-stage-login"]));
  console.log("owner stage: isolated startup and unverified candidate marker OK");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { stageDouyinImageDraft } from "../src/main/services/upLoad/dyImageDraftGuard.mjs";
const req = { accountKey: "a", requestId: "r", images: ["/tmp/a.png", "/tmp/b.png"], draft: true };
function fixture(overrides = {}) {
  const calls = [];
  const owned = { sessionVerified: true, accountKey: "a" };
  const bound = { ...owned, requestId: "r", imageOrder: [...req.images] };
  const defaults = {
    inspect: async () => ({ ...owned, draftState: "clear", revision: "0" }),
    stage: async ({ expectedRevision }) => {
      assert.equal(expectedRevision, "0");
      return { ...bound, draftState: "staged", revision: "1" };
    },
    saveDraft: async ({ expectedRevision }) => assert.equal(expectedRevision, "1"),
    readBack: async () => ({ ...bound, draftState: "saved" }),
  };
  const adapter = Object.fromEntries(Object.entries({ ...defaults, ...overrides }).map(
    ([key, f]) => [key, (...args) => { calls.push(key); return f(...args); }]
  ));
  return { calls, adapter };
}
test("requires explicit draft intent before adapter use", async () => {
  const { calls, adapter } = fixture();
  assert.equal((await stageDouyinImageDraft({ ...req, draft: false, adapter })).code, "INVALID_DRAFT_REQUEST");
  assert.deepEqual(calls, []);
});
test("never mutates an unbound session, existing draft, uncertain draft, or missing revision", async () => {
  for (const [state, code] of [
    [{ sessionVerified: true, accountKey: "other", draftState: "clear" }, "REQUIRES_BROWSER_SESSION"],
    [{ sessionVerified: true, accountKey: "a", draftState: "existing" }, "EXISTING_OR_UNKNOWN_DRAFT"],
    [{ sessionVerified: true, accountKey: "a" }, "EXISTING_OR_UNKNOWN_DRAFT"],
    [{ sessionVerified: true, accountKey: "a", draftState: "clear" }, "DRAFT_STATE_UNVERIFIED"],
  ]) {
    const { calls, adapter } = fixture({ inspect: async () => state });
    assert.equal((await stageDouyinImageDraft({ ...req, adapter })).code, code);
    assert.deepEqual(calls, ["inspect"]);
  }
});
test("out of order images block save", async () => {
  const { calls, adapter } = fixture({ stage: async () => ({ sessionVerified: true, accountKey: "a", requestId: "r", draftState: "staged", revision: "1", imageOrder: [...req.images].reverse() }) });
  assert.equal((await stageDouyinImageDraft({ ...req, adapter })).code, "DRAFT_STAGE_UNVERIFIED");
  assert.deepEqual(calls, ["inspect", "stage"]);
});
test("save requires on-request, on-account ordered readback", async () => {
  const { adapter } = fixture({ readBack: async () => ({ sessionVerified: true, accountKey: "a", requestId: "wrong", imageOrder: req.images, draftState: "saved" }) });
  assert.equal((await stageDouyinImageDraft({ ...req, adapter })).code, "DRAFT_SAVE_UNVERIFIED");
  const valid = fixture();
  assert.deepEqual(await stageDouyinImageDraft({ ...req, adapter: valid.adapter }), { ok: true, published: false, draftVerified: true, code: "DRAFT_VERIFIED" });
  assert.deepEqual(valid.calls, ["inspect", "stage", "saveDraft", "readBack"]);
});
test("an uncertain save is not retried", async () => {
  const { calls, adapter } = fixture({ saveDraft: async () => { throw Error("lost receipt"); } });
  assert.equal((await stageDouyinImageDraft({ ...req, adapter })).code, "DRAFT_OUTCOME_UNKNOWN");
  assert.deepEqual(calls, ["inspect", "stage", "saveDraft"]);
});

// Draft-only orchestration for a trusted browser adapter. Not yet wired to CLI.
export async function stageDouyinImageDraft({ adapter, accountKey, requestId, images, draft } = {}) {
  const fail = (code) => ({ ok: false, published: false, draftVerified: false, code });
  if (draft !== true || !accountKey || !requestId || !Array.isArray(images) ||
      !images.length || images.some((x) => typeof x !== "string" || !x)) {
    return fail("INVALID_DRAFT_REQUEST");
  }
  const paths = [...images];
  if (["inspect", "stage", "saveDraft", "readBack"].some((key) =>
    typeof adapter?.[key] !== "function")) return fail("REQUIRES_BROWSER_SESSION");
  const binding = { accountKey, requestId };
  const owned = (state) => state?.sessionVerified === true && state.accountKey === accountKey;
  const sameRequest = (state) => owned(state) && state?.requestId === requestId;
  const ordered = (state) => Array.isArray(state?.imageOrder) &&
    state.imageOrder.length === paths.length && paths.every((x, i) => state.imageOrder[i] === x);
  let mutationStarted = false;
  try {
    const before = await adapter.inspect({ ...binding });
    if (!owned(before)) return fail("REQUIRES_BROWSER_SESSION");
    if (before.draftState !== "clear") return fail("EXISTING_OR_UNKNOWN_DRAFT");
    mutationStarted = true;
    // The concrete adapter must enforce this revision atomically, under its verified session lock.
    if (typeof before.revision !== "string" || !before.revision) return fail("DRAFT_STATE_UNVERIFIED");
    const staged = await adapter.stage({ ...binding, expectedRevision: before.revision, images: [...paths] });
    if (!sameRequest(staged) || !ordered(staged) || staged.draftState !== "staged" ||
        typeof staged.revision !== "string" || !staged.revision) return fail("DRAFT_STAGE_UNVERIFIED");
    await adapter.saveDraft({ ...binding, expectedRevision: staged.revision });
    const saved = await adapter.readBack({ ...binding });
    if (!sameRequest(saved) || !ordered(saved) || saved.draftState !== "saved") {
      return fail("DRAFT_SAVE_UNVERIFIED");
    }
    return { ok: true, published: false, draftVerified: true, code: "DRAFT_VERIFIED" };
  } catch {
    // An uncertain mutation must not be retried automatically or treated as success.
    return fail(mutationStarted ? "DRAFT_OUTCOME_UNKNOWN" : "DRAFT_STATE_UNVERIFIED");
  }
}

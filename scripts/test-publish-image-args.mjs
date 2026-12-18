import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contractPath = path.resolve(here, "../src/shared/imagePostContract.js");
const parserPath = path.resolve(here, "../src/main/cli/parsePublishImageArgs.js");
const cliIndexPath = path.resolve(here, "../src/main/cli/index.js");

const tmpLoadDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-img-load-"));
let contractMod;
let parserMod;

try {
  const contractSrc = fs.readFileSync(contractPath, "utf8");
  const contractMjs = path.join(tmpLoadDir, "imagePostContract.mjs");
  fs.writeFileSync(contractMjs, contractSrc, "utf8");
  contractMod = await import(pathToFileURL(contractMjs).href);

  const parserSrc = fs
    .readFileSync(parserPath, "utf8")
    .replace(
      '"../../shared/imagePostContract.js"',
      JSON.stringify(pathToFileURL(contractMjs).href)
    );
  const parserMjs = path.join(tmpLoadDir, "parsePublishImageArgs.mjs");
  fs.writeFileSync(parserMjs, parserSrc, "utf8");
  parserMod = await import(pathToFileURL(parserMjs).href);
} finally {
  // Cleaned after tests finish below
}

const {
  IMAGE_POST_PLATFORMS,
  normalizeImagePostPlatform,
  validateImageList,
  validateCoverRatio16x9,
  validateCoverPath,
  buildOfflineHandoffPayload,
  buildNotImplementedResult,
} = contractMod;

const {
  parsePublishImageArgs,
  publishImageHelpText,
} = parserMod;

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mm-publish-image-"));
const img1 = path.join(tmpDir, "01.jpg");
const img2 = path.join(tmpDir, "02.png");
const img3 = path.join(tmpDir, "03.webp");
const cover16x9 = path.join(tmpDir, "cover_16x9.jpg");
const emptyImg = path.join(tmpDir, "empty.jpg");
const fakeMp4 = path.join(tmpDir, "clip.mp4");
const fakeMov = path.join(tmpDir, "clip.mov");
const fakeMkv = path.join(tmpDir, "clip.mkv");
const txtFile = path.join(tmpDir, "notes.txt");
const subDir = path.join(tmpDir, "subdir.jpg");

try {
  fs.writeFileSync(img1, Buffer.from("fake-jpg-1"));
  fs.writeFileSync(img2, Buffer.from("fake-png-2"));
  fs.writeFileSync(img3, Buffer.from("fake-webp-3"));
  fs.writeFileSync(cover16x9, Buffer.from("fake-cover"));
  fs.writeFileSync(emptyImg, Buffer.alloc(0));
  fs.writeFileSync(fakeMp4, Buffer.from("fake-mp4"));
  fs.writeFileSync(fakeMov, Buffer.from("fake-mov"));
  fs.writeFileSync(fakeMkv, Buffer.from("fake-mkv"));
  fs.writeFileSync(txtFile, "not an image");
  fs.mkdirSync(subDir);

  test("Phase 1 platform specs match contract", () => {
    assert.deepEqual(Object.keys(IMAGE_POST_PLATFORMS), ["dy", "sph", "blbl", "tietu"]);
    assert.equal(IMAGE_POST_PLATFORMS.dy.mode, "native_multi_image");
    assert.equal(IMAGE_POST_PLATFORMS.dy.forbidVideoConversion, true);
    assert.equal(IMAGE_POST_PLATFORMS.sph.mode, "native_multi_image");
    assert.equal(IMAGE_POST_PLATFORMS.sph.forbidVideoConversion, true);
    assert.equal(IMAGE_POST_PLATFORMS.blbl.mode, "opus_column");
    assert.equal(IMAGE_POST_PLATFORMS.blbl.preserveCoverRatio, "16:9");
    assert.equal(IMAGE_POST_PLATFORMS.tietu.mode, "offline_handoff");
    assert.equal(IMAGE_POST_PLATFORMS.tietu.requiresAccount, false);
  });

  test("normalizeImagePostPlatform supports aliases and rejects out-of-scope platforms", () => {
    assert.equal(normalizeImagePostPlatform("dy").platform, "dy");
    assert.equal(normalizeImagePostPlatform("Douyin").platform, "dy");
    assert.equal(normalizeImagePostPlatform("抖音").platform, "dy");
    assert.equal(normalizeImagePostPlatform("sph").platform, "sph");
    assert.equal(normalizeImagePostPlatform("channels").platform, "sph");
    assert.equal(normalizeImagePostPlatform("weixin_channels").platform, "sph");
    assert.equal(normalizeImagePostPlatform("视频号").platform, "sph");
    assert.equal(normalizeImagePostPlatform("blbl").platform, "blbl");
    assert.equal(normalizeImagePostPlatform("bilibili").platform, "blbl");
    assert.equal(normalizeImagePostPlatform("B站").platform, "blbl");
    assert.equal(normalizeImagePostPlatform("tietu").platform, "tietu");
    assert.equal(normalizeImagePostPlatform("贴图号").platform, "tietu");

    for (const bad of ["gzh", "wechat_mp", "xhs", "公众号", "小红书"]) {
      const res = normalizeImagePostPlatform(bad);
      assert.equal(res.ok, false, `Expected ${bad} to be rejected`);
      assert.equal(res.code, "UNSUPPORTED_PLATFORM");
    }
    assert.equal(normalizeImagePostPlatform("").code, "MISSING_PLATFORM");
  });

  test("sph and dy non-MP4 guard rejects video extensions", () => {
    for (const [plat, vid] of [
      ["sph", fakeMp4],
      ["sph", fakeMov],
      ["sph", fakeMkv],
      ["dy", fakeMp4],
    ]) {
      const res = validateImageList([img1, vid], { platformKey: plat, checkExists: true });
      assert.equal(res.ok, false);
      assert.equal(res.code, "VIDEO_NOT_ALLOWED");
    }
  });

  test("validateImageList enforces non-empty, extension, existence, regular file, and max count", () => {
    assert.equal(validateImageList([], { platformKey: "dy" }).code, "EMPTY_IMAGES");
    assert.equal(validateImageList([txtFile], { platformKey: "dy", checkExists: true }).code, "INVALID_IMAGE_EXT");
    assert.equal(
      validateImageList([path.join(tmpDir, "missing.jpg")], { platformKey: "dy", checkExists: true }).code,
      "IMAGE_NOT_FOUND"
    );
    assert.equal(validateImageList([emptyImg], { platformKey: "dy", checkExists: true }).code, "IMAGE_EMPTY");
    assert.equal(validateImageList([subDir], { platformKey: "dy", checkExists: true }).code, "IMAGE_NOT_FILE");
    assert.equal(
      validateImageList(Array(19).fill(img1), { platformKey: "sph", checkExists: false }).code,
      "TOO_MANY_IMAGES"
    );
    const ok = validateImageList([img1, img2, img3], { platformKey: "sph", checkExists: true });
    assert.equal(ok.ok, true);
    assert.equal(ok.images.length, 3);
  });

  test("blbl 16:9 cover preservation helper accepts 16:9 and rejects square/vertical", () => {
    assert.equal(validateCoverRatio16x9(1920, 1080).ok, true);
    assert.equal(validateCoverRatio16x9(1280, 720).ok, true);
    const sq = validateCoverRatio16x9(1080, 1080);
    assert.equal(sq.ok, false);
    assert.equal(sq.code, "INVALID_COVER_RATIO");
    const vert = validateCoverRatio16x9(1080, 1920);
    assert.equal(vert.ok, false);
    assert.equal(vert.code, "INVALID_COVER_RATIO");
    assert.equal(
      validateCoverPath(cover16x9, { platformKey: "blbl", checkExists: true, width: 1920, height: 1080 }).ok,
      true
    );
    assert.equal(
      validateCoverPath(cover16x9, { platformKey: "blbl", checkExists: true, width: 1080, height: 1440 }).code,
      "INVALID_COVER_RATIO"
    );
    assert.equal(
      validateCoverPath(path.join(tmpDir, "no_cover.jpg"), { platformKey: "blbl", checkExists: true }).code,
      "COVER_NOT_FOUND"
    );
    assert.equal(
      validateCoverPath(fakeMp4, { platformKey: "blbl", checkExists: true }).code,
      "VIDEO_NOT_ALLOWED"
    );
  });

  test("tietu offline handoff payload never claims published or uploaded", () => {
    const payload = buildOfflineHandoffPayload({
      platformKey: "tietu",
      images: [img1, img2],
      title: "贴图标题",
      content: "正文",
      coverPath: cover16x9,
      draft: true,
    });
    assert.equal(payload.ok, true);
    assert.equal(payload.published, false);
    assert.equal(payload.uploaded, false);
    assert.equal(payload.mode, "offline_handoff");
    assert.equal(payload.platform, "tietu");
    assert.deepEqual(payload.images, [img1, img2]);
    assert.equal(payload.title, "贴图标题");
    assert.equal(payload.content, "正文");
    assert.equal(payload.draft, true);
  });

  test("dy/sph/blbl NOT_IMPLEMENTED helper fails closed", () => {
    for (const key of ["dy", "sph", "blbl"]) {
      const r = buildNotImplementedResult(IMAGE_POST_PLATFORMS[key]);
      assert.equal(r.ok, false);
      assert.equal(r.published, false);
      assert.equal(r.code, "NOT_IMPLEMENTED");
      assert.equal(r.platform, key);
    }
  });

  test("parsePublishImageArgs handles valid inputs, help, repeated --image, and errors", () => {
    assert.equal(parsePublishImageArgs(["--help"]).value.help, true);
    assert.ok(publishImageHelpText().includes("publish-image"));

    const dy = parsePublishImageArgs([
      "-p", "dy",
      "--phone", "13800000000",
      "--images", `${img1},${img2}`,
      "--title", "抖音图文",
      "--content", "描述",
      "--draft",
    ]);
    assert.equal(dy.ok, true);
    assert.equal(dy.value.platform, "dy");
    assert.deepEqual(dy.value.images, [img1, img2]);
    assert.equal(dy.value.draft, true);

    const blbl = parsePublishImageArgs([
      "-p", "bilibili",
      "--account", "郭生一",
      "--image", img1,
      "--image", img3,
      "--horizontal-cover", cover16x9,
    ]);
    assert.equal(blbl.ok, true);
    assert.equal(blbl.value.platform, "blbl");
    assert.equal(blbl.value.horizontalCoverPath, cover16x9);
    assert.deepEqual(blbl.value.images, [img1, img3]);

    const tietu = parsePublishImageArgs([
      "-p", "tietu",
      "--images", img1,
    ]);
    assert.equal(tietu.ok, true);
    assert.equal(tietu.value.platform, "tietu");
    assert.equal(tietu.value.platformSpec.mode, "offline_handoff");

    assert.equal(
      parsePublishImageArgs(["-p", "sph", "--images", img1]).code,
      "MISSING_ACCOUNT"
    );
    assert.equal(
      parsePublishImageArgs(["-p", "sph", "--phone", "u1", "--images", fakeMp4]).code,
      "VIDEO_NOT_ALLOWED"
    );
    assert.equal(
      parsePublishImageArgs(["-p", "xhs", "--phone", "u1", "--images", img1]).code,
      "UNSUPPORTED_PLATFORM"
    );
    assert.equal(
      parsePublishImageArgs(["-p", "dy", "--bogus"]).code,
      "UNKNOWN_FLAG"
    );
    assert.equal(
      parsePublishImageArgs(["-p"]).code,
      "MISSING_VALUE"
    );
  });

  test("src/main/cli/index.js wires publish-image command cleanly", () => {
    const cliSrc = fs.readFileSync(cliIndexPath, "utf8");
    assert.ok(cliSrc.includes('cmd === "publish-image"'));
    assert.ok(cliSrc.includes("buildOfflineHandoffPayload"));
    assert.ok(cliSrc.includes("buildNotImplementedResult"));
    assert.ok(cliSrc.includes("return 3;"));
  });

  console.log(`\nALL ${passed}/${passed} TESTS PASSED`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(tmpLoadDir, { recursive: true, force: true });
}

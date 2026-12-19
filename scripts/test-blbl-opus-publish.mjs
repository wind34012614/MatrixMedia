import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contractPath = path.resolve(here, "../src/shared/imagePostContract.js");
const blblPath = path.resolve(here, "../src/main/services/upLoad/blblOpus.js");
const ptConfigPath = path.resolve(here, "../src/main/config/ptConfig.js");
const cliIndexPath = path.resolve(here, "../src/main/cli/index.js");

const tmpLoad = fs.mkdtempSync(path.join(os.tmpdir(), "mm-blbl-opus-test-"));
const contractMjs = path.join(tmpLoad, "imagePostContract.mjs");
const blblMjs = path.join(tmpLoad, "blblOpus.mjs");
fs.writeFileSync(contractMjs, fs.readFileSync(contractPath, "utf8"), "utf8");
fs.writeFileSync(
  blblMjs,
  fs
    .readFileSync(blblPath, "utf8")
    .replace('"../../../shared/imagePostContract.js"', JSON.stringify(pathToFileURL(contractMjs).href)),
  "utf8"
);

const {
  BLBL_OPUS_UPLOAD_URL,
  BLBL_ARTICLE_UPLOAD_URL,
  isBlblAuthError,
  buildBlblOpusPayload,
  executeBlblOpusPublish,
} = await import(pathToFileURL(blblMjs).href);

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

function makeMockPage({
  url = BLBL_OPUS_UPLOAD_URL,
  gotoUrl = BLBL_OPUS_UPLOAD_URL,
  bodyText = "发动态",
  afterClickUrl = BLBL_OPUS_UPLOAD_URL,
  afterClickBody = "发布成功",
  elements = {},
} = {}) {
  let currentUrl = url;
  let currentBody = bodyText;
  return {
    url: () => currentUrl,
    goto: async () => { currentUrl = gotoUrl; },
    evaluate: async () => currentBody,
    $: async (sel) => {
      const val = elements[sel];
      if (!val) return null;
      if (val === "file") return { uploadFile: async () => {} };
      if (val === "input") return { type: async () => {} };
      if (val === "button") {
        return {
          click: async () => {
            currentUrl = afterClickUrl;
            currentBody = afterClickBody;
          },
        };
      }
      return null;
    },
  };
}

try {
  await test("ptConfig defines 哔哩哔哩.articleUpload and opusUpload", () => {
    const src = fs.readFileSync(ptConfigPath, "utf8");
    assert.ok(src.includes(`articleUpload: "${BLBL_ARTICLE_UPLOAD_URL}"`));
    assert.ok(src.includes(`opusUpload: "${BLBL_OPUS_UPLOAD_URL}"`));
  });

  await test("buildBlblOpusPayload preserves 16:9 cover and rejects non-16:9 / MP4", () => {
    const ok = buildBlblOpusPayload({
      images: ["/tmp/01.jpg", "/tmp/02.png"],
      title: "B站专栏",
      content: "正文",
      horizontalCoverPath: "/tmp/cover16x9.jpg",
      coverWidth: 1920,
      coverHeight: 1080,
      subMode: "article",
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.payload.preserveCoverRatio, "16:9");
    assert.equal(ok.payload.autoCrop, false);
    assert.equal(ok.payload.uploadUrl, BLBL_ARTICLE_UPLOAD_URL);
    assert.equal(ok.payload.coverPath, "/tmp/cover16x9.jpg");

    assert.equal(
      buildBlblOpusPayload({
        images: ["/tmp/01.jpg"],
        coverPath: "/tmp/sq.jpg",
        coverWidth: 1080,
        coverHeight: 1080,
      }).code,
      "INVALID_COVER_RATIO"
    );
    assert.equal(
      buildBlblOpusPayload({ images: ["/tmp/bad.mp4"] }).code,
      "VIDEO_NOT_ALLOWED"
    );
  });

  await test("isBlblAuthError detects -101, 300330, HTTP 401, passport URL, and HTML login", () => {
    assert.equal(isBlblAuthError({ json: { code: -101, message: "账号未登录" } }), true);
    assert.equal(isBlblAuthError({ json: { code: 300330 } }), true);
    assert.equal(isBlblAuthError({ status: 401 }), true);
    assert.equal(isBlblAuthError({ url: "https://passport.bilibili.com/login" }), true);
    assert.equal(isBlblAuthError({ bodyText: "<!doctype html><html>扫码登录</html>" }), true);
    assert.equal(isBlblAuthError({ json: { code: 0, message: "OK" }, bodyText: "正常" }), false);
  });

  await test("executeBlblOpusPublish happy path preserves 16:9 cover (publish & draft)", async () => {
    const built = buildBlblOpusPayload({
      images: ["/tmp/01.jpg"],
      title: "标题",
      content: "内容",
      horizontalCoverPath: "/tmp/c16x9.jpg",
      coverWidth: 1280,
      coverHeight: 720,
    });
    const page = makeMockPage({
      elements: {
        'input[type="file"][accept*="image"]': "file",
        'input[type="file"][data-role="cover"]': "file",
        'input[placeholder*="标题"]': "input",
        '.bili-rich-textarea__inner[contenteditable="true"]': "input",
        'button:has-text("发布")': "button",
      },
    });
    const res = await executeBlblOpusPublish({
      page,
      payload: built.payload,
      apiResponse: { status: 200, json: { code: 0 } },
    });
    assert.equal(res.ok, true);
    assert.equal(res.published, true);
    assert.equal(res.preserveCoverRatio, "16:9");
    assert.equal(res.autoCrop, false);
    assert.equal(res.coverPreserved, true);

    const draftBuilt = buildBlblOpusPayload({
      images: ["/tmp/01.jpg"],
      content: "草稿",
      draft: true,
    });
    const draftPage = makeMockPage({
      afterClickBody: "草稿已保存",
      elements: {
        'input[type="file"][accept*="image"]': "file",
        'div[contenteditable="true"]': "input",
        'button:has-text("存草稿")': "button",
      },
    });
    const dRes = await executeBlblOpusPublish({ page: draftPage, payload: draftBuilt.payload });
    assert.equal(dRes.ok, true);
    assert.equal(dRes.published, false);
    assert.equal(dRes.draftSaved, true);
  });

  await test("executeBlblOpusPublish fails closed on -101, HTML login, missing cover input, autoCrop, and unconfirmed publish", async () => {
    const built = buildBlblOpusPayload({
      images: ["/tmp/01.jpg"],
      content: "内容",
      horizontalCoverPath: "/tmp/c16x9.jpg",
      coverWidth: 1920,
      coverHeight: 1080,
    });

    assert.equal(
      (await executeBlblOpusPublish({
        page: makeMockPage({}),
        payload: { ...built.payload, autoCrop: true },
      })).code,
      "COVER_CROP_FORBIDDEN"
    );

    assert.equal(
      (await executeBlblOpusPublish({
        page: makeMockPage({ elements: { 'input[type="file"][accept*="image"]': "file" } }),
        payload: built.payload,
      })).code,
      "COVER_INPUT_MISSING"
    );

    const fullEls = {
      'input[type="file"][accept*="image"]': "file",
      'input[type="file"][data-role="cover"]': "file",
      'div[contenteditable="true"]': "input",
      'button:has-text("发布")': "button",
    };

    assert.equal(
      (await executeBlblOpusPublish({
        page: makeMockPage({ elements: fullEls }),
        payload: built.payload,
        apiResponse: { status: 200, json: { code: -101, message: "账号未登录" } },
      })).code,
      "LOGIN_REQUIRED"
    );

    assert.equal(
      (await executeBlblOpusPublish({
        page: makeMockPage({ elements: fullEls, afterClickBody: "发动态" }),
        payload: built.payload,
      })).code,
      "PUBLISH_UNCONFIRMED"
    );
  });

  await test("cli/index.js wires blbl to blblOpus.js", () => {
    const cli = fs.readFileSync(cliIndexPath, "utf8");
    assert.ok(cli.includes("buildBlblOpusPayload"));
    assert.ok(cli.includes('v.platform === "blbl"'));
    assert.ok(cli.includes('preserveCoverRatio: "16:9"'));
  });

  console.log(`\nALL ${passed}/${passed} BLBL TESTS PASSED`);
} finally {
  fs.rmSync(tmpLoad, { recursive: true, force: true });
}

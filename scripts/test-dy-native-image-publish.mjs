import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contractPath = path.resolve(here, "../src/shared/imagePostContract.js");
const dyPath = path.resolve(here, "../src/main/services/upLoad/dyImage.js");
const ptConfigPath = path.resolve(here, "../src/main/config/ptConfig.js");
const cliIndexPath = path.resolve(here, "../src/main/cli/index.js");

const tmpLoad = fs.mkdtempSync(path.join(os.tmpdir(), "mm-dy-img-test-"));
const contractMjs = path.join(tmpLoad, "imagePostContract.mjs");
const dyMjs = path.join(tmpLoad, "dyImage.mjs");
fs.writeFileSync(contractMjs, fs.readFileSync(contractPath, "utf8"), "utf8");
fs.writeFileSync(
  dyMjs,
  fs
    .readFileSync(dyPath, "utf8")
    .replace('"../../../shared/imagePostContract.js"', JSON.stringify(pathToFileURL(contractMjs).href)),
  "utf8"
);

const {
  DOUYIN_IMAGE_UPLOAD_URL,
  isDouyinLoginPage,
  buildDouyinImagePayload,
  verifyImageUploadOrder,
  executeDouyinImagePublish,
} = await import(pathToFileURL(dyMjs).href);

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

function makeMockPage({
  url = DOUYIN_IMAGE_UPLOAD_URL,
  gotoUrl = DOUYIN_IMAGE_UPLOAD_URL,
  bodyText = "发布图文",
  afterClickUrl = "https://creator.douyin.com/creator-micro/content/manage",
  afterClickBody = "发布成功",
  elements = {},
} = {}) {
  let currentUrl = url;
  let currentBody = bodyText;
  const actions = [];
  return {
    actions,
    url: () => currentUrl,
    goto: async (target) => {
      actions.push(["goto", target]);
      currentUrl = gotoUrl;
    },
    evaluate: async () => currentBody,
    $: async (sel) => {
      if (elements[sel] === false) return null;
      if (elements[sel] === undefined && sel.includes("has-text")) {
        return {
          click: async () => {
            actions.push(["click", sel]);
            currentUrl = afterClickUrl;
            currentBody = afterClickBody;
          },
        };
      }
      if (elements[sel] === "file") {
        return { uploadFile: async (...files) => actions.push(["upload", files]) };
      }
      if (elements[sel] === "input") {
        return { type: async (txt) => actions.push(["type", sel, txt]) };
      }
      if (elements[sel] === "button") {
        return {
          click: async () => {
            actions.push(["click", sel]);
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
  await test("ptConfig defines 抖音.imageUpload URL", () => {
    const src = fs.readFileSync(ptConfigPath, "utf8");
    assert.ok(src.includes('imageUpload: "https://creator.douyin.com/creator-micro/content/post/image?enter_from=publish_page"'));
  });

  await test("buildDouyinImagePayload validates ordered images, hashtags, and forbids MP4", () => {
    const ok = buildDouyinImagePayload({
      images: ["/tmp/01.jpg", "/tmp/02.png"],
      title: "抖音多图测试",
      content: "正文内容",
      tags: ["中医", "#养生"],
      draft: true,
      phone: "13800000000",
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.payload.mode, "native_multi_image");
    assert.equal(ok.payload.forbidVideoConversion, true);
    assert.deepEqual(ok.payload.tags, ["#中医", "#养生"]);
    assert.equal(ok.payload.draft, true);

    assert.equal(
      buildDouyinImagePayload({ images: ["/tmp/a.mp4"] }).code,
      "VIDEO_NOT_ALLOWED"
    );
    assert.equal(
      buildDouyinImagePayload({ images: ["/tmp/a.jpg"], convertToVideo: true }).code,
      "VIDEO_CONVERSION_FORBIDDEN"
    );
    assert.equal(buildDouyinImagePayload({ images: [] }).code, "EMPTY_IMAGES");
  });

  await test("verifyImageUploadOrder checks exact count and sequence", () => {
    assert.equal(
      verifyImageUploadOrder(["/a/1.jpg", "/a/2.png"], ["1.jpg", { name: "2.png" }]).ok,
      true
    );
    assert.equal(
      verifyImageUploadOrder(["/a/1.jpg", "/a/2.png"], ["2.png", "1.jpg"]).code,
      "IMAGE_ORDER_MISMATCH"
    );
    assert.equal(
      verifyImageUploadOrder(["/a/1.jpg", "/a/2.png"], ["1.jpg"]).code,
      "IMAGE_ORDER_MISMATCH"
    );
  });

  await test("isDouyinLoginPage detects login redirects and QR text", () => {
    assert.equal(isDouyinLoginPage({ url: "https://creator.douyin.com/login" }), true);
    assert.equal(isDouyinLoginPage({ url: "https://passport.douyin.com/check" }), true);
    assert.equal(isDouyinLoginPage({ bodyText: "请扫码登录" }), true);
    assert.equal(isDouyinLoginPage({ url: DOUYIN_IMAGE_UPLOAD_URL, bodyText: "发布图文" }), false);
  });

  await test("executeDouyinImagePublish happy path (publish & draft) with ordered upload", async () => {
    const built = buildDouyinImagePayload({
      images: ["/tmp/01.jpg", "/tmp/02.png"],
      title: "标题",
      content: "内容",
      tags: ["标签1"],
      draft: false,
    });
    const page = makeMockPage({
      elements: {
        'input[type="file"]': "file",
        'input[placeholder*="填写作品标题"]': "input",
        'div[contenteditable="true"].zone-container': "input",
        'button:has-text("发布")': "button",
      },
    });
    const res = await executeDouyinImagePublish({
      page,
      payload: built.payload,
      uploadedOrderReader: async () => ["01.jpg", "02.png"],
    });
    assert.equal(res.ok, true);
    assert.equal(res.published, true);
    assert.equal(res.imageCount, 2);

    const draftBuilt = buildDouyinImagePayload({
      images: ["/tmp/01.jpg"],
      title: "草稿标题",
      content: "草稿内容",
      draft: true,
    });
    const draftPage = makeMockPage({
      afterClickUrl: DOUYIN_IMAGE_UPLOAD_URL,
      afterClickBody: "草稿已保存",
      elements: {
        'input[type="file"]': "file",
        'input[placeholder*="作品标题"]': "input",
        'div[contenteditable="true"]': "input",
        'button:has-text("保存草稿")': "button",
      },
    });
    const dRes = await executeDouyinImagePublish({ page: draftPage, payload: draftBuilt.payload });
    assert.equal(dRes.ok, true);
    assert.equal(dRes.published, false);
    assert.equal(dRes.draftSaved, true);
  });

  await test("executeDouyinImagePublish fails closed on login redirect, missing selectors, order mismatch, and unconfirmed publish", async () => {
    const built = buildDouyinImagePayload({
      images: ["/tmp/01.jpg", "/tmp/02.png"],
      title: "标题",
      content: "内容",
    });

    const loginPage = makeMockPage({ gotoUrl: "https://creator.douyin.com/login", bodyText: "扫码登录" });
    assert.equal((await executeDouyinImagePublish({ page: loginPage, payload: built.payload })).code, "LOGIN_REQUIRED");

    const noFilePage = makeMockPage({ elements: {} });
    assert.equal((await executeDouyinImagePublish({ page: noFilePage, payload: built.payload })).code, "IMAGE_INPUT_MISSING");

    const badOrderPage = makeMockPage({
      elements: { 'input[type="file"]': "file" },
    });
    assert.equal(
      (await executeDouyinImagePublish({
        page: badOrderPage,
        payload: built.payload,
        uploadedOrderReader: async () => ["02.png", "01.jpg"],
      })).code,
      "IMAGE_ORDER_MISMATCH"
    );

    const noTitlePage = makeMockPage({
      elements: { 'input[type="file"]': "file" },
    });
    assert.equal((await executeDouyinImagePublish({ page: noTitlePage, payload: built.payload })).code, "TITLE_INPUT_MISSING");

    const noSubmitPage = makeMockPage({
      elements: {
        'input[type="file"]': "file",
        'input[placeholder*="填写作品标题"]': "input",
        'div[contenteditable="true"]': "input",
        'button:has-text("发布")': false,
        'button.primary-btn': false,
      },
    });
    assert.equal((await executeDouyinImagePublish({ page: noSubmitPage, payload: built.payload })).code, "SUBMIT_BUTTON_MISSING");

    const unconfirmedPage = makeMockPage({
      afterClickUrl: DOUYIN_IMAGE_UPLOAD_URL,
      afterClickBody: "发布图文",
      elements: {
        'input[type="file"]': "file",
        'input[placeholder*="填写作品标题"]': "input",
        'div[contenteditable="true"]': "input",
        'button:has-text("发布")': "button",
      },
    });
    const unconf = await executeDouyinImagePublish({ page: unconfirmedPage, payload: built.payload });
    assert.equal(unconf.ok, false);
    assert.equal(unconf.published, false);
    assert.equal(unconf.code, "PUBLISH_UNCONFIRMED");
  });

  await test("cli/index.js wires dy to dyImage.js", () => {
    const cli = fs.readFileSync(cliIndexPath, "utf8");
    assert.ok(cli.includes("buildDouyinImagePayload"));
    assert.ok(cli.includes('v.platform === "dy"'));
    assert.ok(cli.includes("REQUIRES_BROWSER_SESSION"));
  });

  console.log(`\nALL ${passed}/${passed} DY TESTS PASSED`);
} finally {
  fs.rmSync(tmpLoad, { recursive: true, force: true });
}

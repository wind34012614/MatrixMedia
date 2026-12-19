import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contractPath = path.resolve(here, "../src/shared/imagePostContract.js");
const sphPath = path.resolve(here, "../src/main/services/upLoad/sphImage.js");
const cliIndexPath = path.resolve(here, "../src/main/cli/index.js");

const tmpLoad = fs.mkdtempSync(path.join(os.tmpdir(), "mm-sph-img-test-"));
const contractMjs = path.join(tmpLoad, "imagePostContract.mjs");
const sphMjs = path.join(tmpLoad, "sphImage.mjs");
fs.writeFileSync(contractMjs, fs.readFileSync(contractPath, "utf8"), "utf8");
fs.writeFileSync(
  sphMjs,
  fs
    .readFileSync(sphPath, "utf8")
    .replace('"../../../shared/imagePostContract.js"', JSON.stringify(pathToFileURL(contractMjs).href)),
  "utf8"
);

const {
  SPH_IMAGE_UPLOAD_URL,
  isSphLoginPage,
  buildSphImagePayload,
  detectNativeImageEntry,
  executeSphImagePublish,
} = await import(pathToFileURL(sphMjs).href);

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS: ${name}`);
}

function makeMockPage({
  url = SPH_IMAGE_UPLOAD_URL,
  gotoUrl = SPH_IMAGE_UPLOAD_URL,
  bodyText = "发表图文",
  afterClickUrl = "https://channels.weixin.qq.com/platform/post/list",
  afterClickBody = "发表成功",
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
      if (val === "tab") return { click: async () => {} };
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
  await test("buildSphImagePayload enforces forbidVideoConversion and rejects MP4/MOV/MKV", () => {
    assert.equal(
      buildSphImagePayload({ images: ["/tmp/1.jpg"], convertToVideo: true }).code,
      "VIDEO_CONVERSION_FORBIDDEN"
    );
    for (const bad of ["/tmp/a.mp4", "/tmp/a.mov", "/tmp/a.mkv"]) {
      assert.equal(buildSphImagePayload({ images: [bad] }).code, "VIDEO_NOT_ALLOWED");
    }
    const ok = buildSphImagePayload({
      images: ["/tmp/1.jpg", "/tmp/2.png"],
      title: "视频号图文",
      content: "描述",
      draft: true,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.payload.forbidVideoConversion, true);
    assert.equal(ok.payload.uploadUrl, SPH_IMAGE_UPLOAD_URL);
  });

  await test("isSphLoginPage detects 300330/300333/300334, QR text, and login URL", () => {
    for (const c of [300330, 300333, 300334]) {
      assert.equal(isSphLoginPage({ errCode: c }), true);
    }
    assert.equal(isSphLoginPage({ url: "https://channels.weixin.qq.com/login" }), true);
    assert.equal(isSphLoginPage({ bodyText: "请使用微信扫码" }), true);
    assert.equal(isSphLoginPage({ url: SPH_IMAGE_UPLOAD_URL, bodyText: "发表图文" }), false);
  });

  await test("detectNativeImageEntry succeeds on tab/input and fails closed on video-only page", async () => {
    const videoOnly = makeMockPage({ elements: { 'input[type="file"][accept*="video"]': "file" } });
    const miss = await detectNativeImageEntry(videoOnly);
    assert.equal(miss.ok, false);
    assert.equal(miss.code, "NATIVE_IMAGE_ENTRY_MISSING");

    const hasTab = makeMockPage({ elements: { 'button:has-text("发表图文")': "tab" } });
    assert.equal((await detectNativeImageEntry(hasTab)).kind, "tab_or_button");
  });

  await test("executeSphImagePublish happy path (publish & draft)", async () => {
    const built = buildSphImagePayload({
      images: ["/tmp/01.jpg", "/tmp/02.png"],
      title: "标题",
      content: "正文",
    });
    const page = makeMockPage({
      elements: {
        'button:has-text("发表图文")': "tab",
        'input[type="file"][accept*="image"]': "file",
        'input[placeholder*="填写标题"]': "input",
        'div[contenteditable="true"]': "input",
        'button:has-text("发表")': "button",
      },
    });
    const res = await executeSphImagePublish({
      page,
      payload: built.payload,
      uploadedOrderReader: async () => ["01.jpg", "02.png"],
    });
    assert.equal(res.ok, true);
    assert.equal(res.published, true);
    assert.equal(res.forbidVideoConversion, true);
    assert.equal(res.imageCount, 2);

    const draftBuilt = buildSphImagePayload({ images: ["/tmp/01.jpg"], content: "草稿", draft: true });
    const draftPage = makeMockPage({
      afterClickUrl: SPH_IMAGE_UPLOAD_URL,
      afterClickBody: "已保存草稿",
      elements: {
        'input[type="file"][accept*="image"]': "file",
        'div[contenteditable="true"]': "input",
        'button:has-text("保存草稿")': "button",
      },
    });
    const dRes = await executeSphImagePublish({ page: draftPage, payload: draftBuilt.payload });
    assert.equal(dRes.ok, true);
    assert.equal(dRes.published, false);
    assert.equal(dRes.draftSaved, true);
  });

  await test("executeSphImagePublish fails closed on auth expired, missing entry, order mismatch, and unconfirmed submit", async () => {
    const built = buildSphImagePayload({ images: ["/tmp/01.jpg", "/tmp/02.png"], content: "正文" });

    assert.equal(
      (await executeSphImagePublish({
        page: makeMockPage({ gotoUrl: "https://channels.weixin.qq.com/login", bodyText: "登录已过期" }),
        payload: built.payload,
      })).code,
      "AUTH_EXPIRED"
    );

    assert.equal(
      (await executeSphImagePublish({
        page: makeMockPage({ elements: {} }),
        payload: built.payload,
      })).code,
      "NATIVE_IMAGE_ENTRY_MISSING"
    );

    assert.equal(
      (await executeSphImagePublish({
        page: makeMockPage({ elements: { 'input[type="file"][accept*="image"]': "file" } }),
        payload: built.payload,
        uploadedOrderReader: async () => ["02.png", "01.jpg"],
      })).code,
      "IMAGE_ORDER_MISMATCH"
    );

    assert.equal(
      (await executeSphImagePublish({
        page: makeMockPage({
          afterClickUrl: SPH_IMAGE_UPLOAD_URL,
          afterClickBody: "发表图文",
          elements: {
            'input[type="file"][accept*="image"]': "file",
            'div[contenteditable="true"]': "input",
            'button:has-text("发表")': "button",
          },
        }),
        payload: built.payload,
      })).code,
      "PUBLISH_UNCONFIRMED"
    );
  });

  await test("cli/index.js wires sph to sphImage.js", () => {
    const cli = fs.readFileSync(cliIndexPath, "utf8");
    assert.ok(cli.includes("buildSphImagePayload"));
    assert.ok(cli.includes('v.platform === "sph"'));
    assert.ok(cli.includes("forbidVideoConversion: true"));
  });

  console.log(`\nALL ${passed}/${passed} SPH TESTS PASSED`);
} finally {
  fs.rmSync(tmpLoad, { recursive: true, force: true });
}

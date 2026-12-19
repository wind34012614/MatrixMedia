"use strict";

import path from "path";
import {
  IMAGE_POST_PLATFORMS,
  validateImageList,
} from "../../../shared/imagePostContract.js";

/**
 * 视频号原生多图发布器（Phase 1）
 * 目标页面与 sph.js 复用同一创作者中心入口：https://channels.weixin.qq.com/platform/post/create
 * 硬性约束：严禁将多图静默合成为 MP4（forbidVideoConversion: true）
 */
export const SPH_IMAGE_UPLOAD_URL =
  "https://channels.weixin.qq.com/platform/post/create";

export const SPH_IMAGE_SELECTORS = Object.freeze({
  nativeImageEntry: Object.freeze([
    'button:has-text("发表图文")',
    'button:has-text("图文")',
    'div[role="tab"]:has-text("图文")',
    'a[href*="post/create"][data-type="image"]',
  ]),
  imageFileInputs: Object.freeze([
    'input[type="file"][accept*="image"]',
    'input[type="file"][multiple][accept*="png"]',
  ]),
  contentEditors: Object.freeze([
    'div[contenteditable="true"].input-editor',
    'div[contenteditable="true"]',
  ]),
  titleInputs: Object.freeze([
    'input[placeholder*="填写标题"]',
    'input[placeholder*="短标题"]',
    'input[placeholder*="标题"]',
  ]),
  draftButtons: Object.freeze([
    'button:has-text("保存草稿")',
    'button:has-text("存草稿")',
  ]),
  publishButtons: Object.freeze([
    'button:has-text("发表")',
    'button:has-text("发布")',
  ]),
});

const SPH_AUTH_EXPIRED_CODES = Object.freeze([300330, 300333, 300334]);

export function isSphLoginPage({ url = "", bodyText = "", errCode = null } = {}) {
  if (errCode !== null && errCode !== undefined && SPH_AUTH_EXPIRED_CODES.includes(Number(errCode))) {
    return true;
  }
  const u = String(url || "").toLowerCase();
  if (/\/login|qrconnect|passport\.weixin/.test(u)) {
    return true;
  }
  const body = String(bodyText || "");
  if (/扫码登录|请使用微信扫码|登录已过期/.test(body) && !/发表图文|发表视频/.test(body)) {
    return true;
  }
  return false;
}

export function buildSphImagePayload({
  images = [],
  title = "",
  content = "",
  draft = false,
  phone = "",
  convertToVideo = false,
  checkExists = false,
} = {}) {
  if (convertToVideo) {
    return {
      ok: false,
      code: "VIDEO_CONVERSION_FORBIDDEN",
      error: "视频号原生多图严禁转换为 MP4（forbidVideoConversion: true）",
    };
  }
  const imgCheck = validateImageList(images, {
    platformKey: "sph",
    checkExists,
  });
  if (!imgCheck.ok) return imgCheck;

  const spec = IMAGE_POST_PLATFORMS.sph;
  return {
    ok: true,
    payload: {
      platform: spec.key,
      platformName: spec.name,
      mode: spec.mode,
      forbidVideoConversion: true,
      uploadUrl: SPH_IMAGE_UPLOAD_URL,
      phone: String(phone || "").trim(),
      images: imgCheck.images,
      title: String(title || "").trim(),
      content: String(content || ""),
      draft: Boolean(draft),
    },
  };
}

async function findFirstElement(page, selectors) {
  for (const sel of selectors) {
    try {
      const el = await page.$(sel);
      if (el) return { el, selector: sel };
    } catch (_) {}
  }
  return null;
}

export async function detectNativeImageEntry(page) {
  const entry = await findFirstElement(page, SPH_IMAGE_SELECTORS.nativeImageEntry);
  if (entry) {
    return { ok: true, kind: "tab_or_button", entry };
  }
  const imageInput = await findFirstElement(page, SPH_IMAGE_SELECTORS.imageFileInputs);
  if (imageInput) {
    return { ok: true, kind: "direct_input", imageInput };
  }
  return {
    ok: false,
    code: "NATIVE_IMAGE_ENTRY_MISSING",
    error: "视频号创作者页面未检测到原生多图入口（严禁静默回退为 MP4 视频上传）",
  };
}

export function verifyImageUploadOrder(expectedImages = [], uploadedItems = []) {
  if (!Array.isArray(expectedImages) || expectedImages.length === 0) {
    return { ok: false, code: "EMPTY_IMAGES", error: "期望图片列表为空" };
  }
  if (!Array.isArray(uploadedItems) || uploadedItems.length !== expectedImages.length) {
    return {
      ok: false,
      code: "IMAGE_ORDER_MISMATCH",
      expectedCount: expectedImages.length,
      actualCount: Array.isArray(uploadedItems) ? uploadedItems.length : 0,
      error: `视频号已上传图片数量不一致：期望 ${expectedImages.length}，实际 ${Array.isArray(uploadedItems) ? uploadedItems.length : 0}`,
    };
  }
  for (let i = 0; i < expectedImages.length; i += 1) {
    const expName = path.basename(String(expectedImages[i] || ""));
    const rawActual = uploadedItems[i];
    const actName = path.basename(
      typeof rawActual === "string"
        ? rawActual
        : String((rawActual && (rawActual.name || rawActual.fileName)) || "")
    );
    if (!actName || actName !== expName) {
      return {
        ok: false,
        code: "IMAGE_ORDER_MISMATCH",
        index: i,
        expected: expName,
        actual: actName,
        error: `第 ${i + 1} 张图片顺序不一致：期望 "${expName}"，实际 "${actName}"`,
      };
    }
  }
  return { ok: true, count: expectedImages.length };
}

export async function executeSphImagePublish({
  page,
  payload,
  uploadedOrderReader = null,
} = {}) {
  if (!page) {
    return { ok: false, published: false, code: "PAGE_MISSING", error: "缺少 Puppeteer page 实例" };
  }
  if (payload && payload.convertToVideo) {
    return {
      ok: false,
      published: false,
      code: "VIDEO_CONVERSION_FORBIDDEN",
      error: "视频号原生多图严禁转换为 MP4",
    };
  }
  if (!payload || !payload.images || payload.forbidVideoConversion !== true) {
    return {
      ok: false,
      published: false,
      code: "INVALID_PAYLOAD",
      error: "视频号原生多图 payload 无效或未开启 forbidVideoConversion",
    };
  }

  const recheck = validateImageList(payload.images, { platformKey: "sph", checkExists: false });
  if (!recheck.ok) return { ...recheck, published: false };

  const startUrl = typeof page.url === "function" ? page.url() : "";
  const startBody =
    typeof page.evaluate === "function"
      ? await page.evaluate(() => (document && document.body ? document.body.innerText : ""))
      : "";
  if (isSphLoginPage({ url: startUrl, bodyText: startBody })) {
    return {
      ok: false,
      published: false,
      code: "AUTH_EXPIRED",
      error: "视频号登录态已失效，需先扫码登录",
    };
  }

  if (typeof page.goto === "function" && payload.uploadUrl) {
    await page.goto(payload.uploadUrl, { waitUntil: "domcontentloaded" });
    const afterUrl = typeof page.url === "function" ? page.url() : "";
    const afterBody =
      typeof page.evaluate === "function"
        ? await page.evaluate(() => (document && document.body ? document.body.innerText : ""))
        : "";
    if (isSphLoginPage({ url: afterUrl, bodyText: afterBody })) {
      return {
        ok: false,
        published: false,
        code: "AUTH_EXPIRED",
        error: "跳转视频号创作页后检测到登录失效",
      };
    }
  }

  const detected = await detectNativeImageEntry(page);
  if (!detected.ok) {
    return { ...detected, published: false };
  }

  let fileInput = detected.imageInput || null;
  if (detected.kind === "tab_or_button" && typeof detected.entry.el.click === "function") {
    await detected.entry.el.click();
    fileInput = await findFirstElement(page, SPH_IMAGE_SELECTORS.imageFileInputs);
  }
  if (!fileInput || typeof fileInput.el.uploadFile !== "function") {
    return {
      ok: false,
      published: false,
      code: "IMAGE_INPUT_MISSING",
      error: "视频号原生图文入口存在，但未找到图片上传控件 input[accept*=image]",
    };
  }

  await fileInput.el.uploadFile(...payload.images);

  if (typeof uploadedOrderReader === "function") {
    const uploadedItems = await uploadedOrderReader(page);
    const orderCheck = verifyImageUploadOrder(payload.images, uploadedItems);
    if (!orderCheck.ok) return { ...orderCheck, published: false };
  }

  if (payload.title) {
    const titleEl = await findFirstElement(page, SPH_IMAGE_SELECTORS.titleInputs);
    if (!titleEl) {
      return {
        ok: false,
        published: false,
        code: "TITLE_INPUT_MISSING",
        error: "未找到视频号图文标题输入框",
      };
    }
    if (typeof titleEl.el.type === "function") {
      await titleEl.el.type(payload.title);
    }
  }

  if (payload.content) {
    const editorEl = await findFirstElement(page, SPH_IMAGE_SELECTORS.contentEditors);
    if (!editorEl) {
      return {
        ok: false,
        published: false,
        code: "CONTENT_EDITOR_MISSING",
        error: "未找到视频号图文正文编辑器",
      };
    }
    if (typeof editorEl.el.type === "function") {
      await editorEl.el.type(payload.content);
    }
  }

  const submitSelectors = payload.draft
    ? SPH_IMAGE_SELECTORS.draftButtons
    : SPH_IMAGE_SELECTORS.publishButtons;
  const submitEl = await findFirstElement(page, submitSelectors);
  if (!submitEl || typeof submitEl.el.click !== "function") {
    return {
      ok: false,
      published: false,
      code: "SUBMIT_BUTTON_MISSING",
      error: payload.draft ? "未找到视频号草稿按钮" : "未找到视频号图文发表按钮",
    };
  }

  const beforeSubmitUrl = typeof page.url === "function" ? page.url() : "";
  await submitEl.el.click();

  const afterSubmitUrl = typeof page.url === "function" ? page.url() : "";
  const afterSubmitBody =
    typeof page.evaluate === "function"
      ? await page.evaluate(() => (document && document.body ? document.body.innerText : ""))
      : "";
  if (isSphLoginPage({ url: afterSubmitUrl, bodyText: afterSubmitBody })) {
    return {
      ok: false,
      published: false,
      code: "AUTH_EXPIRED",
      error: "提交视频号图文后会话失效",
    };
  }

  const confirmed =
    (afterSubmitUrl && afterSubmitUrl !== beforeSubmitUrl) ||
    /发表成功|发布成功|已保存草稿|保存成功/.test(afterSubmitBody);
  if (!confirmed) {
    return {
      ok: false,
      published: false,
      code: "PUBLISH_UNCONFIRMED",
      error: "点击发表后未检测到页面跳转或成功回执，禁止伪造成功状态",
    };
  }

  return {
    ok: true,
    published: !payload.draft,
    draftSaved: Boolean(payload.draft),
    platform: "sph",
    mode: "native_multi_image",
    forbidVideoConversion: true,
    imageCount: payload.images.length,
    submitSelector: submitEl.selector,
    finalUrl: afterSubmitUrl,
  };
}

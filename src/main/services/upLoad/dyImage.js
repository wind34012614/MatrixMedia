"use strict";

import path from "path";
import {
  IMAGE_POST_PLATFORMS,
  validateImageList,
} from "../../../shared/imagePostContract.js";

/**
 * 抖音原生图文发布器（Phase 1）
 * 参考 dreammis/social-auto-upload (`douyin upload-note`) 与 leaperone/MultiPost-Extension：
 * - 上传页: https://creator.douyin.com/creator-micro/content/post/image?enter_from=publish_page
 * - 标题输入框兼容多种 placeholder 变体（参考 social-auto-upload Issue #275）
 */
export const DOUYIN_IMAGE_UPLOAD_URL =
  "https://creator.douyin.com/creator-micro/content/post/image?enter_from=publish_page";

export const DOUYIN_IMAGE_SELECTORS = Object.freeze({
  fileInput: 'input[type="file"]',
  titleInputs: Object.freeze([
    'input[placeholder*="填写作品标题"]',
    'input[placeholder*="作品标题"]',
    'input[placeholder*="添加标题"]',
    'input[placeholder*="标题"]',
  ]),
  contentEditors: Object.freeze([
    'div[contenteditable="true"].zone-container',
    'div[contenteditable="true"][data-placeholder*="作品简介"]',
    'div[contenteditable="true"]',
  ]),
  draftButtons: Object.freeze([
    'button:has-text("暂存离开")',
    'button:has-text("保存草稿")',
    'button:has-text("存草稿")',
  ]),
  publishButtons: Object.freeze([
    'button:has-text("发布")',
    'button.primary-btn',
  ]),
  uploadedImageCards: Object.freeze([
    '[data-testid="image-item"]',
    '.semi-upload-file-card',
    '.image-preview-item',
  ]),
});

export function isDouyinLoginPage({ url = "", bodyText = "" } = {}) {
  const u = String(url || "").toLowerCase();
  const body = String(bodyText || "");
  if (/\/login|\/signin|passport\.douyin\.com|passport\.bytedance\.com/.test(u)) {
    return true;
  }
  if (/扫码登录|验证码登录|手机号登录/.test(body) && !/发布图文|作品管理/.test(body)) {
    return true;
  }
  return false;
}

export function normalizeDouyinHashtags(tags) {
  if (!tags) return [];
  const list = Array.isArray(tags) ? tags : String(tags).split(/[,\s]+/);
  return list
    .map((t) => String(t || "").trim())
    .filter(Boolean)
    .map((t) => (t.startsWith("#") ? t : `#${t}`));
}

export function buildDouyinImagePayload({
  images = [],
  title = "",
  content = "",
  tags = [],
  draft = false,
  phone = "",
  convertToVideo = false,
  checkExists = false,
} = {}) {
  if (convertToVideo) {
    return {
      ok: false,
      code: "VIDEO_CONVERSION_FORBIDDEN",
      error: "抖音原生图文禁止转换为视频（forbidVideoConversion: true）",
    };
  }
  const imgCheck = validateImageList(images, {
    platformKey: "dy",
    checkExists,
  });
  if (!imgCheck.ok) return imgCheck;

  const spec = IMAGE_POST_PLATFORMS.dy;
  return {
    ok: true,
    payload: {
      platform: spec.key,
      platformName: spec.name,
      mode: spec.mode,
      forbidVideoConversion: spec.forbidVideoConversion,
      uploadUrl: DOUYIN_IMAGE_UPLOAD_URL,
      phone: String(phone || "").trim(),
      images: imgCheck.images,
      title: String(title || "").trim(),
      content: String(content || ""),
      tags: normalizeDouyinHashtags(tags),
      draft: Boolean(draft),
    },
  };
}

export function verifyImageUploadOrder(expectedImages = [], uploadedItems = []) {
  if (!Array.isArray(expectedImages) || expectedImages.length === 0) {
    return {
      ok: false,
      code: "EMPTY_IMAGES",
      error: "期望图片列表为空",
    };
  }
  if (!Array.isArray(uploadedItems) || uploadedItems.length !== expectedImages.length) {
    return {
      ok: false,
      code: "IMAGE_ORDER_MISMATCH",
      expectedCount: expectedImages.length,
      actualCount: Array.isArray(uploadedItems) ? uploadedItems.length : 0,
      error: `已上传图片数量不匹配：期望 ${expectedImages.length}，实际 ${Array.isArray(uploadedItems) ? uploadedItems.length : 0}`,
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

async function findFirstElement(page, selectors) {
  for (const sel of selectors) {
    try {
      const el = await page.$(sel);
      if (el) return { el, selector: sel };
    } catch (_) {}
  }
  return null;
}

export async function executeDouyinImagePublish({
  page,
  payload,
  uploadedOrderReader = null,
} = {}) {
  if (!page) {
    return {
      ok: false,
      published: false,
      code: "PAGE_MISSING",
      error: "缺少 Puppeteer page 实例",
    };
  }
  if (!payload || !payload.images || payload.forbidVideoConversion !== true) {
    return {
      ok: false,
      published: false,
      code: "INVALID_PAYLOAD",
      error: "抖音原生图文 payload 无效或未开启 forbidVideoConversion",
    };
  }

  const recheck = validateImageList(payload.images, {
    platformKey: "dy",
    checkExists: false,
  });
  if (!recheck.ok) {
    return { ...recheck, published: false };
  }

  const startUrl = typeof page.url === "function" ? page.url() : "";
  const startBody =
    typeof page.evaluate === "function"
      ? await page.evaluate(() => (document && document.body ? document.body.innerText : ""))
      : "";
  if (isDouyinLoginPage({ url: startUrl, bodyText: startBody })) {
    return {
      ok: false,
      published: false,
      code: "LOGIN_REQUIRED",
      error: "抖音登录态已失效，需先扫码登录",
    };
  }

  if (typeof page.goto === "function" && payload.uploadUrl) {
    await page.goto(payload.uploadUrl, { waitUntil: "domcontentloaded" });
    const afterGotoUrl = typeof page.url === "function" ? page.url() : "";
    const afterGotoBody =
      typeof page.evaluate === "function"
        ? await page.evaluate(() => (document && document.body ? document.body.innerText : ""))
        : "";
    if (isDouyinLoginPage({ url: afterGotoUrl, bodyText: afterGotoBody })) {
      return {
        ok: false,
        published: false,
        code: "LOGIN_REQUIRED",
        error: "跳转抖音图文发布页后被重定向至登录页",
      };
    }
  }

  const fileInput = await findFirstElement(page, [DOUYIN_IMAGE_SELECTORS.fileInput]);
  if (!fileInput || typeof fileInput.el.uploadFile !== "function") {
    return {
      ok: false,
      published: false,
      code: "IMAGE_INPUT_MISSING",
      error: "未找到抖音图文上传控件 input[type=file]",
    };
  }

  await fileInput.el.uploadFile(...payload.images);

  if (typeof uploadedOrderReader === "function") {
    const uploadedItems = await uploadedOrderReader(page);
    const orderCheck = verifyImageUploadOrder(payload.images, uploadedItems);
    if (!orderCheck.ok) {
      return { ...orderCheck, published: false };
    }
  }

  if (payload.title) {
    const titleEl = await findFirstElement(page, DOUYIN_IMAGE_SELECTORS.titleInputs);
    if (!titleEl) {
      return {
        ok: false,
        published: false,
        code: "TITLE_INPUT_MISSING",
        error: "未找到抖音图文标题输入框（可能发生 placeholder 变更）",
      };
    }
    if (typeof titleEl.el.type === "function") {
      await titleEl.el.type(payload.title);
    }
  }

  const bodyTextToType = [payload.content, ...(payload.tags || [])]
    .filter(Boolean)
    .join(" ")
    .trim();
  if (bodyTextToType) {
    const editorEl = await findFirstElement(page, DOUYIN_IMAGE_SELECTORS.contentEditors);
    if (!editorEl) {
      return {
        ok: false,
        published: false,
        code: "CONTENT_EDITOR_MISSING",
        error: "未找到抖音图文正文编辑器",
      };
    }
    if (typeof editorEl.el.type === "function") {
      await editorEl.el.type(bodyTextToType);
    }
  }

  const submitSelectors = payload.draft
    ? DOUYIN_IMAGE_SELECTORS.draftButtons
    : DOUYIN_IMAGE_SELECTORS.publishButtons;
  const submitEl = await findFirstElement(page, submitSelectors);
  if (!submitEl || typeof submitEl.el.click !== "function") {
    return {
      ok: false,
      published: false,
      code: "SUBMIT_BUTTON_MISSING",
      error: payload.draft ? "未找到抖音草稿保存按钮" : "未找到抖音图文发布按钮",
    };
  }

  const beforeSubmitUrl = typeof page.url === "function" ? page.url() : "";
  await submitEl.el.click();

  const afterSubmitUrl = typeof page.url === "function" ? page.url() : "";
  const afterSubmitBody =
    typeof page.evaluate === "function"
      ? await page.evaluate(() => (document && document.body ? document.body.innerText : ""))
      : "";
  if (isDouyinLoginPage({ url: afterSubmitUrl, bodyText: afterSubmitBody })) {
    return {
      ok: false,
      published: false,
      code: "LOGIN_REQUIRED",
      error: "提交抖音图文后会话失效",
    };
  }

  const confirmed =
    (afterSubmitUrl && afterSubmitUrl !== beforeSubmitUrl) ||
    /发布成功|已发布|草稿已保存|保存成功/.test(afterSubmitBody);
  if (!confirmed) {
    return {
      ok: false,
      published: false,
      code: "PUBLISH_UNCONFIRMED",
      error: "点击提交后未检测到URL跳转或成功提示，禁止伪造成功状态",
    };
  }

  return {
    ok: true,
    published: !payload.draft,
    draftSaved: Boolean(payload.draft),
    platform: "dy",
    mode: "native_multi_image",
    imageCount: payload.images.length,
    submitSelector: submitEl.selector,
    finalUrl: afterSubmitUrl,
  };
}

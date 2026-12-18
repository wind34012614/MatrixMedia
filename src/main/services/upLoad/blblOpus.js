"use strict";

import {
  IMAGE_POST_PLATFORMS,
  validateImageList,
  validateCoverPath,
} from "../../../shared/imagePostContract.js";

/**
 * B站图文动态 / 专栏发布器（Phase 1）
 * 参考 adoresever/bilibili-mcp (`bili_send_dynamic` / Opus) 与现有 blbl.js / coverCompat.js：
 * - 图文动态页: https://t.bilibili.com/
 * - 专栏编辑页: https://member.bilibili.com/platform/upload/text/edit
 * - 硬性约束: 保留 16:9 封面比例，禁止静默裁切破坏封面
 */
export const BLBL_OPUS_UPLOAD_URL = "https://t.bilibili.com/";
export const BLBL_ARTICLE_UPLOAD_URL =
  "https://member.bilibili.com/platform/upload/text/edit";

export const BLBL_OPUS_SELECTORS = Object.freeze({
  imageInput: Object.freeze([
    'input[type="file"][accept*="image"]',
    'input[type="file"]',
  ]),
  titleInput: Object.freeze([
    'input[placeholder*="标题"]',
    '.bili-dyn-publishing__title input',
  ]),
  contentEditor: Object.freeze([
    '.bili-rich-textarea__inner[contenteditable="true"]',
    'div[contenteditable="true"]',
  ]),
  coverInput: Object.freeze([
    'input[type="file"][data-role="cover"]',
    '.cover-upload input[type="file"]',
  ]),
  draftButtons: Object.freeze([
    'button:has-text("存草稿")',
    'button:has-text("保存草稿")',
  ]),
  publishButtons: Object.freeze([
    'button:has-text("发布")',
    '.bili-dyn-publishing__action.launcher',
  ]),
});

export function isBlblAuthError({
  url = "",
  status = 200,
  bodyText = "",
  json = null,
} = {}) {
  if (Number(status) === 401 || Number(status) === 403) {
    return true;
  }
  const u = String(url || "").toLowerCase();
  if (/passport\.bilibili\.com\/login|\/account\/login/.test(u)) {
    return true;
  }
  if (json && typeof json === "object") {
    const code = Number(json.code);
    if (code === -101 || code === 300330) return true;
  }
  const body = String(bodyText || "");
  if (
    (/<!doctype\s+html|<html/i.test(body) &&
      /passport\.bilibili\.com|账号未登录|扫码登录|立即登录/i.test(body))
  ) {
    return true;
  }
  if (/账号未登录|请先登录/.test(body) && !/发布成功|草稿已保存/.test(body)) {
    return true;
  }
  return false;
}

export function buildBlblOpusPayload({
  images = [],
  title = "",
  content = "",
  coverPath = null,
  horizontalCoverPath = null,
  coverWidth,
  coverHeight,
  draft = false,
  phone = "",
  subMode = "opus",
  checkExists = false,
} = {}) {
  const imgCheck = validateImageList(images, {
    platformKey: "blbl",
    checkExists,
  });
  if (!imgCheck.ok) return imgCheck;

  const chosenCover = horizontalCoverPath || coverPath || "";
  if (chosenCover) {
    const coverCheck = validateCoverPath(chosenCover, {
      platformKey: "blbl",
      checkExists,
      label: horizontalCoverPath ? "横版封面" : "封面",
      width: coverWidth,
      height: coverHeight,
    });
    if (!coverCheck.ok) return coverCheck;
  }

  const spec = IMAGE_POST_PLATFORMS.blbl;
  const uploadUrl =
    subMode === "article" ? BLBL_ARTICLE_UPLOAD_URL : BLBL_OPUS_UPLOAD_URL;

  return {
    ok: true,
    payload: {
      platform: spec.key,
      platformName: spec.name,
      mode: spec.mode,
      subMode: subMode === "article" ? "article" : "opus",
      forbidVideoConversion: true,
      preserveCoverRatio: spec.preserveCoverRatio,
      autoCrop: false,
      uploadUrl,
      phone: String(phone || "").trim(),
      images: imgCheck.images,
      title: String(title || "").trim(),
      content: String(content || ""),
      coverPath: chosenCover || null,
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

export async function executeBlblOpusPublish({
  page,
  payload,
  apiResponse = null,
} = {}) {
  if (!page) {
    return { ok: false, published: false, code: "PAGE_MISSING", error: "缺少 Puppeteer page 实例" };
  }
  if (!payload || !payload.images || payload.preserveCoverRatio !== "16:9") {
    return {
      ok: false,
      published: false,
      code: "INVALID_PAYLOAD",
      error: "B站图文 payload 无效或未声明 preserveCoverRatio: 16:9",
    };
  }
  if (payload.autoCrop === true) {
    return {
      ok: false,
      published: false,
      code: "COVER_CROP_FORBIDDEN",
      error: "B站图文必须保留原 16:9 封面，禁止自动裁切覆盖",
    };
  }

  const imgCheck = validateImageList(payload.images, { platformKey: "blbl", checkExists: false });
  if (!imgCheck.ok) return { ...imgCheck, published: false };

  const startUrl = typeof page.url === "function" ? page.url() : "";
  const startBody =
    typeof page.evaluate === "function"
      ? await page.evaluate(() => (document && document.body ? document.body.innerText : ""))
      : "";
  if (isBlblAuthError({ url: startUrl, bodyText: startBody })) {
    return {
      ok: false,
      published: false,
      code: "LOGIN_REQUIRED",
      error: "B站登录态已失效（未登录 / -101），请先扫码登录",
    };
  }

  if (typeof page.goto === "function" && payload.uploadUrl) {
    await page.goto(payload.uploadUrl, { waitUntil: "domcontentloaded" });
    const afterUrl = typeof page.url === "function" ? page.url() : "";
    const afterBody =
      typeof page.evaluate === "function"
        ? await page.evaluate(() => (document && document.body ? document.body.innerText : ""))
        : "";
    if (isBlblAuthError({ url: afterUrl, bodyText: afterBody })) {
      return {
        ok: false,
        published: false,
        code: "LOGIN_REQUIRED",
        error: "跳转B站图文页后被重定向至登录页",
      };
    }
  }

  const fileInput = await findFirstElement(page, BLBL_OPUS_SELECTORS.imageInput);
  if (!fileInput || typeof fileInput.el.uploadFile !== "function") {
    return {
      ok: false,
      published: false,
      code: "IMAGE_INPUT_MISSING",
      error: "未找到B站图文图片上传控件",
    };
  }
  await fileInput.el.uploadFile(...payload.images);

  if (payload.coverPath) {
    const coverInput = await findFirstElement(page, BLBL_OPUS_SELECTORS.coverInput);
    if (!coverInput || typeof coverInput.el.uploadFile !== "function") {
      return {
        ok: false,
        published: false,
        code: "COVER_INPUT_MISSING",
        error: "指定了B站 16:9 封面，但未找到封面上传控件（禁止静默丢弃封面）",
      };
    }
    await coverInput.el.uploadFile(payload.coverPath);
  }

  if (payload.title) {
    const titleEl = await findFirstElement(page, BLBL_OPUS_SELECTORS.titleInput);
    if (titleEl && typeof titleEl.el.type === "function") {
      await titleEl.el.type(payload.title);
    }
  }

  if (payload.content) {
    const editorEl = await findFirstElement(page, BLBL_OPUS_SELECTORS.contentEditor);
    if (!editorEl) {
      return {
        ok: false,
        published: false,
        code: "CONTENT_EDITOR_MISSING",
        error: "未找到B站图文正文编辑器",
      };
    }
    if (typeof editorEl.el.type === "function") {
      await editorEl.el.type(payload.content);
    }
  }

  const submitSelectors = payload.draft
    ? BLBL_OPUS_SELECTORS.draftButtons
    : BLBL_OPUS_SELECTORS.publishButtons;
  const submitEl = await findFirstElement(page, submitSelectors);
  if (!submitEl || typeof submitEl.el.click !== "function") {
    return {
      ok: false,
      published: false,
      code: "SUBMIT_BUTTON_MISSING",
      error: payload.draft ? "未找到B站草稿保存按钮" : "未找到B站图文发布按钮",
    };
  }

  const beforeSubmitUrl = typeof page.url === "function" ? page.url() : "";
  await submitEl.el.click();

  if (apiResponse) {
    if (isBlblAuthError(apiResponse)) {
      return {
        ok: false,
        published: false,
        code: "LOGIN_REQUIRED",
        error: "B站接口返回登录失效（-101 / 401 / HTML 登录页）",
      };
    }
    if (apiResponse.json && Number(apiResponse.json.code) !== 0) {
      return {
        ok: false,
        published: false,
        code: "API_ERROR",
        apiCode: apiResponse.json.code,
        error: `B站接口返回异常 code=${apiResponse.json.code}: ${apiResponse.json.message || ""}`,
      };
    }
  }

  const afterSubmitUrl = typeof page.url === "function" ? page.url() : "";
  const afterSubmitBody =
    typeof page.evaluate === "function"
      ? await page.evaluate(() => (document && document.body ? document.body.innerText : ""))
      : "";
  if (isBlblAuthError({ url: afterSubmitUrl, bodyText: afterSubmitBody })) {
    return {
      ok: false,
      published: false,
      code: "LOGIN_REQUIRED",
      error: "提交B站图文后会话失效",
    };
  }

  const apiOk = Boolean(apiResponse && apiResponse.json && Number(apiResponse.json.code) === 0);
  const confirmed =
    apiOk ||
    (afterSubmitUrl && afterSubmitUrl !== beforeSubmitUrl) ||
    /发布成功|草稿已保存|保存成功/.test(afterSubmitBody);
  if (!confirmed) {
    return {
      ok: false,
      published: false,
      code: "PUBLISH_UNCONFIRMED",
      error: "未检测到B站 API 成功码、URL 跳转或成功提示，禁止伪造成功状态",
    };
  }

  return {
    ok: true,
    published: !payload.draft,
    draftSaved: Boolean(payload.draft),
    platform: "blbl",
    mode: "opus_column",
    preserveCoverRatio: "16:9",
    autoCrop: false,
    coverPreserved: Boolean(payload.coverPath),
    imageCount: payload.images.length,
    submitSelector: submitEl.selector,
    finalUrl: afterSubmitUrl,
  };
}

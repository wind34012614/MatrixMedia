"use strict";

import fs from "fs";
import path from "path";

export const ALLOWED_IMAGE_EXTENSIONS = Object.freeze([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
]);

export const VIDEO_EXTENSIONS = Object.freeze([
  ".mp4",
  ".mov",
  ".mkv",
  ".avi",
  ".flv",
  ".wmv",
  ".webm",
  ".m4v",
]);

export const IMAGE_POST_PLATFORMS = Object.freeze({
  dy: Object.freeze({
    key: "dy",
    name: "抖音",
    mode: "native_multi_image",
    forbidVideoConversion: true,
    minImages: 1,
    maxImages: 35,
    preserveCoverRatio: null,
    requiresAccount: true,
  }),
  sph: Object.freeze({
    key: "sph",
    name: "视频号",
    mode: "native_multi_image",
    forbidVideoConversion: true,
    minImages: 1,
    maxImages: 18,
    preserveCoverRatio: null,
    requiresAccount: true,
  }),
  blbl: Object.freeze({
    key: "blbl",
    name: "哔哩哔哩",
    mode: "opus_column",
    forbidVideoConversion: true,
    minImages: 1,
    maxImages: 20,
    preserveCoverRatio: "16:9",
    requiresAccount: true,
  }),
  tietu: Object.freeze({
    key: "tietu",
    name: "贴图号",
    mode: "offline_handoff",
    forbidVideoConversion: true,
    minImages: 1,
    maxImages: 30,
    preserveCoverRatio: null,
    requiresAccount: false,
  }),
});

const PLATFORM_ALIAS_MAP = Object.freeze({
  dy: "dy",
  douyin: "dy",
  抖音: "dy",
  sph: "sph",
  channels: "sph",
  weixin_channels: "sph",
  视频号: "sph",
  blbl: "blbl",
  bilibili: "blbl",
  b站: "blbl",
  哔哩哔哩: "blbl",
  tietu: "tietu",
  tietuhao: "tietu",
  贴图号: "tietu",
});

export function normalizeImagePostPlatform(input) {
  const raw = String(input || "").trim();
  if (!raw) {
    return {
      ok: false,
      code: "MISSING_PLATFORM",
      error: "缺少平台参数 -p/--platform（Phase 1 支持: dy | sph | blbl | tietu）",
    };
  }
  const key = PLATFORM_ALIAS_MAP[raw.toLowerCase()] || PLATFORM_ALIAS_MAP[raw];
  if (!key || !IMAGE_POST_PLATFORMS[key]) {
    return {
      ok: false,
      code: "UNSUPPORTED_PLATFORM",
      error: `Phase 1 原生图文不支持平台 "${raw}"（仅支持: dy | sph | blbl | tietu）`,
    };
  }
  return {
    ok: true,
    platform: key,
    spec: IMAGE_POST_PLATFORMS[key],
  };
}

function checkLocalFile(absPath, label, codes) {
  if (!fs.existsSync(absPath)) {
    return {
      ok: false,
      code: codes.notFound,
      error: `${label}文件不存在: ${absPath}`,
    };
  }
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch (e) {
    return {
      ok: false,
      code: codes.notFile,
      error: `无法读取${label}文件: ${absPath} (${e && e.message ? e.message : String(e)})`,
    };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      code: codes.notFile,
      error: `${label}路径不是普通文件: ${absPath}`,
    };
  }
  if (stat.size <= 0) {
    return {
      ok: false,
      code: codes.empty,
      error: `${label}文件为空（0 字节）: ${absPath}`,
    };
  }
  return { ok: true, size: stat.size };
}

export function validateImageList(images, options = {}) {
  const {
    platformKey = null,
    checkExists = false,
    minImages: minOverride,
    maxImages: maxOverride,
  } = options;
  const spec = platformKey ? IMAGE_POST_PLATFORMS[platformKey] || null : null;
  const minImages = minOverride != null ? minOverride : (spec ? spec.minImages : 1);
  const maxImages = maxOverride != null ? maxOverride : (spec ? spec.maxImages : 35);

  if (!Array.isArray(images) || images.length === 0) {
    return {
      ok: false,
      code: "EMPTY_IMAGES",
      error: "图片列表不能为空（至少需要 1 张图片）",
    };
  }
  if (images.length < minImages) {
    return {
      ok: false,
      code: "TOO_FEW_IMAGES",
      error: `图片数量不足: 至少需要 ${minImages} 张，实际 ${images.length} 张`,
    };
  }
  if (images.length > maxImages) {
    return {
      ok: false,
      code: "TOO_MANY_IMAGES",
      error: `图片数量超限: 最多允许 ${maxImages} 张，实际 ${images.length} 张`,
    };
  }

  const resolved = [];
  for (let i = 0; i < images.length; i += 1) {
    const raw = String(images[i] == null ? "" : images[i]).trim();
    if (!raw) {
      return {
        ok: false,
        code: "INVALID_IMAGE_PATH",
        error: `第 ${i + 1} 张图片路径为空`,
      };
    }
    const absPath = path.resolve(raw);
    const ext = path.extname(absPath).toLowerCase();

    if (VIDEO_EXTENSIONS.includes(ext)) {
      const targetName = spec ? `${spec.name}(${spec.key})` : "原生图文";
      return {
        ok: false,
        code: "VIDEO_NOT_ALLOWED",
        error: `${targetName} 为原生图文模式，禁止传入视频文件 (${ext}): ${absPath}`,
      };
    }
    if (!ALLOWED_IMAGE_EXTENSIONS.includes(ext)) {
      return {
        ok: false,
        code: "INVALID_IMAGE_EXT",
        error: `不支持的图片格式 "${ext || "(无扩展名)"}"（仅支持 ${ALLOWED_IMAGE_EXTENSIONS.join(", ")}）: ${absPath}`,
      };
    }

    if (checkExists) {
      const fileCheck = checkLocalFile(absPath, `第 ${i + 1} 张图片`, {
        notFound: "IMAGE_NOT_FOUND",
        notFile: "IMAGE_NOT_FILE",
        empty: "IMAGE_EMPTY",
      });
      if (!fileCheck.ok) return fileCheck;
    }

    resolved.push(absPath);
  }

  return {
    ok: true,
    images: resolved,
  };
}

export function validateCoverRatio16x9(width, height, tolerance = 0.03) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return {
      ok: false,
      code: "INVALID_COVER_DIMENSIONS",
      error: `封面尺寸无效: width=${width}, height=${height}`,
    };
  }
  const expected = 16 / 9;
  const actual = w / h;
  const relDiff = Math.abs(actual - expected) / expected;
  if (relDiff > tolerance) {
    return {
      ok: false,
      code: "INVALID_COVER_RATIO",
      expected: "16:9",
      actualRatio: Number(actual.toFixed(4)),
      error: `B站封面须保持 16:9 比例，实际尺寸 ${w}x${h}（比例 ${actual.toFixed(3)}，目标 1.778）`,
    };
  }
  return {
    ok: true,
    expected: "16:9",
    ratio: Number(actual.toFixed(4)),
  };
}

export function validateCoverPath(coverPath, options = {}) {
  const {
    checkExists = false,
    label = "封面",
    width,
    height,
    platformKey = null,
    tolerance = 0.03,
  } = options;
  const raw = String(coverPath == null ? "" : coverPath).trim();
  if (!raw) {
    return { ok: true, coverPath: null };
  }

  const absPath = path.resolve(raw);
  const ext = path.extname(absPath).toLowerCase();
  if (VIDEO_EXTENSIONS.includes(ext)) {
    return {
      ok: false,
      code: "VIDEO_NOT_ALLOWED",
      error: `${label}不能使用视频文件 (${ext}): ${absPath}`,
    };
  }
  if (!ALLOWED_IMAGE_EXTENSIONS.includes(ext)) {
    return {
      ok: false,
      code: "INVALID_COVER_EXT",
      error: `不支持的${label}格式 "${ext || "(无扩展名)"}"（仅支持 ${ALLOWED_IMAGE_EXTENSIONS.join(", ")}）: ${absPath}`,
    };
  }

  if (checkExists) {
    const fileCheck = checkLocalFile(absPath, label, {
      notFound: "COVER_NOT_FOUND",
      notFile: "COVER_NOT_FILE",
      empty: "COVER_EMPTY",
    });
    if (!fileCheck.ok) return fileCheck;
  }

  if (
    platformKey === "blbl" &&
    (width !== undefined || height !== undefined)
  ) {
    const ratioCheck = validateCoverRatio16x9(width, height, tolerance);
    if (!ratioCheck.ok) return ratioCheck;
  }

  return { ok: true, coverPath: absPath };
}

export function buildOfflineHandoffPayload({
  platformKey = "tietu",
  phone = "",
  images = [],
  title = "",
  content = "",
  coverPath = null,
  horizontalCoverPath = null,
  draft = false,
} = {}) {
  const spec = IMAGE_POST_PLATFORMS[platformKey] || IMAGE_POST_PLATFORMS.tietu;
  return {
    ok: true,
    published: false,
    uploaded: false,
    mode: "offline_handoff",
    platform: spec.key,
    platformName: spec.name,
    phone: String(phone || "").trim(),
    title: String(title || ""),
    content: String(content || ""),
    images: Array.isArray(images) ? images.slice() : [],
    cover: coverPath || null,
    horizontalCover: horizontalCoverPath || null,
    draft: Boolean(draft),
    reason: "贴图号 Phase 1 采用离线交付模式，不执行自动发布",
  };
}

export function buildNotImplementedResult(platformSpec) {
  const key = platformSpec && platformSpec.key ? platformSpec.key : "unknown";
  const name = platformSpec && platformSpec.name ? platformSpec.name : key;
  const mode = platformSpec && platformSpec.mode ? platformSpec.mode : "unknown";
  return {
    ok: false,
    published: false,
    code: "NOT_IMPLEMENTED",
    platform: key,
    platformName: name,
    mode,
    error: `${name}(${key}) 原生图文上传器（${mode}）尚未接入，仅完成 Phase 1 参数与契约校验`,
  };
}

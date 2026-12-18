"use strict";

import {
  normalizeImagePostPlatform,
  validateImageList,
  validateCoverPath,
} from "../../shared/imagePostContract.js";

export function publishImageHelpText() {
  return [
    "用法: <应用> cli publish-image -p <dy|sph|blbl|tietu> [选项]",
    "",
    "选项:",
    "  -p, --platform <平台>      必填: dy/douyin | sph/channels/weixin_channels | blbl/bilibili | tietu",
    "  --phone, --account <账号>  dy/sph/blbl 必填，tietu 可选",
    "  --images <p1,p2,...>       必填: 有序图片路径（支持逗号分隔或重复传入 --image）",
    "  --image <path>             可重复传入以追加单张图片",
    "  --title <标题>             可选: 图文标题",
    "  --content <正文>           可选: 图文正文",
    "  --cover <path>             可选: 封面图路径",
    "  --horizontal-cover <path>  可选: 横版封面图路径（B站保留 16:9）",
    "  --draft                    可选: 保存为草稿",
    "  -h, --help                 显示帮助",
  ].join("\n");
}

function takeValue(argv, index, flag) {
  if (index + 1 >= argv.length) {
    return {
      ok: false,
      code: "MISSING_VALUE",
      error: `参数 ${flag} 缺少值`,
    };
  }
  return { ok: true, value: argv[index + 1], nextIndex: index + 1 };
}

export function parsePublishImageArgs(argv = [], options = {}) {
  const { checkExists = true } = options;
  const args = Array.isArray(argv) ? argv : [];
  if (args.includes("--help") || args.includes("-h")) {
    return { ok: true, value: { help: true } };
  }

  let rawPlatform = "";
  let phone = "";
  const rawImages = [];
  let title = "";
  let content = "";
  let rawCover = "";
  let rawHorizontalCover = "";
  let draft = false;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "-p" || a === "--platform") {
      const r = takeValue(args, i, a);
      if (!r.ok) return r;
      rawPlatform = r.value;
      i = r.nextIndex;
    } else if (a === "--phone" || a === "--account") {
      const r = takeValue(args, i, a);
      if (!r.ok) return r;
      phone = String(r.value || "").trim();
      i = r.nextIndex;
    } else if (a === "--images") {
      const r = takeValue(args, i, a);
      if (!r.ok) return r;
      const parts = String(r.value || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      rawImages.push(...parts);
      i = r.nextIndex;
    } else if (a === "--image") {
      const r = takeValue(args, i, a);
      if (!r.ok) return r;
      rawImages.push(String(r.value || "").trim());
      i = r.nextIndex;
    } else if (a === "--title") {
      const r = takeValue(args, i, a);
      if (!r.ok) return r;
      title = String(r.value || "");
      i = r.nextIndex;
    } else if (a === "--content") {
      const r = takeValue(args, i, a);
      if (!r.ok) return r;
      content = String(r.value || "");
      i = r.nextIndex;
    } else if (a === "--cover") {
      const r = takeValue(args, i, a);
      if (!r.ok) return r;
      rawCover = String(r.value || "").trim();
      i = r.nextIndex;
    } else if (a === "--horizontal-cover") {
      const r = takeValue(args, i, a);
      if (!r.ok) return r;
      rawHorizontalCover = String(r.value || "").trim();
      i = r.nextIndex;
    } else if (a === "--draft") {
      draft = true;
    } else {
      return {
        ok: false,
        code: "UNKNOWN_FLAG",
        error: `未知参数: ${a}`,
      };
    }
  }

  const plat = normalizeImagePostPlatform(rawPlatform);
  if (!plat.ok) return plat;

  if (plat.spec.requiresAccount && !phone) {
    return {
      ok: false,
      code: "MISSING_ACCOUNT",
      error: `平台 ${plat.spec.name}(${plat.spec.key}) 必须提供 --phone/--account`,
    };
  }

  const imgCheck = validateImageList(rawImages, {
    platformKey: plat.platform,
    checkExists,
  });
  if (!imgCheck.ok) return imgCheck;

  const coverCheck = validateCoverPath(rawCover, {
    checkExists,
    label: "封面",
    platformKey: plat.platform,
  });
  if (!coverCheck.ok) return coverCheck;

  const hCoverCheck = validateCoverPath(rawHorizontalCover, {
    checkExists,
    label: "横版封面",
    platformKey: plat.platform,
  });
  if (!hCoverCheck.ok) return hCoverCheck;

  return {
    ok: true,
    value: {
      help: false,
      platform: plat.platform,
      platformName: plat.spec.name,
      platformSpec: plat.spec,
      phone,
      images: imgCheck.images,
      title,
      content,
      coverPath: coverCheck.coverPath,
      horizontalCoverPath: hCoverCheck.coverPath,
      draft,
    },
  };
}

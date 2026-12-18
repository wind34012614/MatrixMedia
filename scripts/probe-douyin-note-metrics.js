"use strict";

/**
 * 抖音图文单作品详情页深度指标只读探针（Issue #4）。
 *
 * 用法（需在已安装 Electron 依赖的运行环境中执行）：
 *   electron scripts/probe-douyin-note-metrics.js --phone <账号分组> --work-id <19位字符串ID> [--wait-ms 12000]
 *   或：electron scripts/probe-douyin-note-metrics.js --partition <persist:...> --work-id <19位字符串ID>
 *
 * 安全与数据口径约束（严格遵守 Issue #4）：
 * - 只读嗅探页面自身响应，不发起写操作、不编辑作品、不读取/输出 Cookie、Token、Authorization 或完整响应体。
 * - workId 全程保持十进制字符串，禁止转 Number（避免 19 位 ID JS 精度丢失）。
 * - API 路径仅保留 pathname（剥离所有 query/hash 参数与签名）。
 * - 目标指标缺失一律保持 null，绝不补 0；绝不用 avg_play_duration 等无关字段替代「平均浏览图片数」。
 */

const fs = require("fs");
const path = require("path");

const TARGET_METRIC_KEYS = {
  avgImagesViewed: {
    label: "平均浏览图片数",
    patterns: [/avg.*image/i, /image.*view/i, /pic.*view/i, /browse.*image/i, /平均浏览图片/],
  },
  swipeAwayRate: {
    label: "划走率",
    patterns: [/swipe.*away/i, /skip.*rate/i, /bounce.*rate/i, /exit.*rate/i, /划走率/],
  },
  captionExpandRate: {
    label: "文案展开率",
    patterns: [/expand.*rate/i, /caption.*expand/i, /desc.*expand/i, /unfold.*rate/i, /文案展开率/],
  },
  coverClickRate: {
    label: "封面点击率",
    patterns: [/cover.*click/i, /cover.*ctr/i, /ctr/i, /封面点击率/],
  },
  completionReadRate: {
    label: "完读率",
    patterns: [/read.*finish/i, /finish.*read/i, /complete.*read/i, /完读率/],
  },
};

const EXCLUDED_KEY_PATTERN = /avg_play_duration|play_duration|cookie|token|secret|auth|password|signature|x-secsdk/i;

function validateWorkId(raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (!/^\d+$/.test(s)) {
    throw new Error("work-id 必须为纯数字十进制字符串（禁止传数值型或空值）");
  }
  return s;
}

function sanitizePathname(rawUrl) {
  try {
    return new URL(String(rawUrl || ""), "https://creator.douyin.com").pathname;
  } catch (_) {
    const clean = String(rawUrl || "").split("?")[0].split("#")[0];
    return clean.startsWith("/") ? clean : "/" + clean;
  }
}

function formatIsoWithTimezone(date = new Date()) {
  const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const hh = pad(offsetMin / 60);
  const mm = pad(offsetMin % 60);
  return (
    date.getFullYear() +
    "-" +
    pad(date.getMonth() + 1) +
    "-" +
    pad(date.getDate()) +
    "T" +
    pad(date.getHours()) +
    ":" +
    pad(date.getMinutes()) +
    ":" +
    pad(date.getSeconds()) +
    sign +
    hh +
    ":" +
    mm
  );
}

function scanCandidateMetrics(apiPath, jsonBody, maxDepth = 6) {
  const matches = [];
  const safePath = sanitizePathname(apiPath);

  const walk = (node, jsonPath, depth) => {
    if (node == null || depth > maxDepth) return;
    if (Array.isArray(node)) {
      node.slice(0, 50).forEach((item, idx) => walk(item, `${jsonPath}[${idx}]`, depth + 1));
      return;
    }
    if (typeof node !== "object") return;

    for (const [key, val] of Object.entries(node)) {
      if (EXCLUDED_KEY_PATTERN.test(key)) continue;
      const nextPath = jsonPath ? `${jsonPath}.${key}` : key;
      for (const [metricId, cfg] of Object.entries(TARGET_METRIC_KEYS)) {
        if (cfg.patterns.some((re) => re.test(key))) {
          matches.push({
            metricId,
            label: cfg.label,
            apiPath: safePath,
            jsonPath: nextPath,
            key,
            valueType: val === null ? "null" : Array.isArray(val) ? "array" : typeof val,
          });
        }
      }
      if (typeof val === "object" && val !== null) {
        walk(val, nextPath, depth + 1);
      }
    }
  };

  walk(jsonBody, "", 0);
  return matches;
}

function buildSanitizedReport({ workId, partition, observedAt, sniffedResponses }) {
  const safeWorkId = validateWorkId(workId);
  const pathSet = new Set();
  const matchedKeys = [];

  for (const item of sniffedResponses || []) {
    if (!item || !item.url) continue;
    const p = sanitizePathname(item.url);
    pathSet.add(p);
    if (item.json && typeof item.json === "object") {
      matchedKeys.push(...scanCandidateMetrics(p, item.json));
    }
  }

  const candidateMetrics = {
    avgImagesViewed: null,
    swipeAwayRate: null,
    captionExpandRate: null,
    coverClickRate: null,
    completionReadRate: null,
  };

  for (const m of matchedKeys) {
    if (candidateMetrics[m.metricId] === null) {
      candidateMetrics[m.metricId] = {
        label: m.label,
        foundKey: m.key,
        apiPath: m.apiPath,
        jsonPath: m.jsonPath,
        valueType: m.valueType,
      };
    }
  }

  return {
    schema: "douyin-note-metrics-probe/v1",
    readOnly: true,
    workId: safeWorkId,
    sourceUrlPath: `/creator-micro/work-management/work-detail/${safeWorkId}`,
    partitionLabel: partition ? String(partition).slice(0, 64) : "",
    observedAt: observedAt || formatIsoWithTimezone(new Date()),
    matchedApiPaths: Array.from(pathSet).sort(),
    candidateMetrics,
    matchedKeys,
    notes: [
      "仅记录脱敏元数据（API pathname、候选键名与类型）；不含 Cookie、Token、请求头、完整响应体或个人数据。",
      "缺失指标保持 null（绝不补 0）；avg_play_duration 已显式排除。",
    ],
  };
}

function parseArgs(argv) {
  const args = { phone: "", partition: "", workId: "", waitMs: 12000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--phone") args.phone = String(argv[++i] || "");
    else if (a === "--partition") args.partition = String(argv[++i] || "");
    else if (a === "--work-id") args.workId = String(argv[++i] || "");
    else if (a === "--wait-ms") args.waitMs = Number(argv[++i]) || 12000;
  }
  return args;
}

function resolvePartitionFromArgs(args) {
  if (args.partition) return args.partition;
  if (!args.phone) {
    throw new Error("请提供 --phone <账号分组> 或 --partition <persist:...>");
  }
  try {
    const { resolveTaskPartition } = require("../src/main/services/accountLookup.js");
    return resolveTaskPartition({ phone: args.phone, pt: "抖音" });
  } catch (_) {
    return `persist:${args.phone}抖音`;
  }
}

async function runElectronProbe(args) {
  const { app, BrowserWindow } = require("electron");
  const { PRELOAD_SOURCE } = require("../src/main/services/dataStats/preloadSource.js");
  const workId = validateWorkId(args.workId);
  const partition = resolvePartitionFromArgs(args);

  await app.whenReady();
  const preloadFile = path.join(app.getPath("userData"), "data-stats", "preload-note-probe.js");
  fs.mkdirSync(path.dirname(preloadFile), { recursive: true });
  fs.writeFileSync(preloadFile, PRELOAD_SOURCE);

  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    webPreferences: {
      partition,
      backgroundThrottling: false,
      preload: preloadFile,
      contextIsolation: false,
    },
  });

  try {
    const targetUrl = `https://creator.douyin.com/creator-micro/work-management/work-detail/${workId}`;
    await win.loadURL(targetUrl);
    await new Promise((r) => setTimeout(r, args.waitMs));
    const finalPath = sanitizePathname(win.webContents.getURL());
    if (/login|passport/i.test(finalPath)) {
      throw new Error("LOGIN_REQUIRED: 当前分区未登录或会话已过期");
    }
    const rawSniffed = await win.webContents.executeJavaScript(
      "(window.__mmSniffed || []).map(x => ({ url: x && x.url, json: x && x.json }))",
      true
    );
    const report = buildSanitizedReport({
      workId,
      partition,
      observedAt: formatIsoWithTimezone(new Date()),
      sniffedResponses: rawSniffed,
    });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    try {
      win.destroy();
    } catch (_) {
      /* ignore */
    }
    app.quit();
  }
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  runElectronProbe(args).catch((err) => {
    console.error(JSON.stringify({ success: false, error: (err && err.message) || String(err) }));
    process.exit(1);
  });
}

module.exports = {
  TARGET_METRIC_KEYS,
  validateWorkId,
  sanitizePathname,
  formatIsoWithTimezone,
  scanCandidateMetrics,
  buildSanitizedReport,
};

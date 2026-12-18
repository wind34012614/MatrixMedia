"use strict";

/**
 * 抖音图文单作品详情页深度指标只读探针（Issue #4）。
 *
 * 安全与数据口径约束：
 * - 只读嗅探页面自身响应，不发起写操作、不编辑作品、不读取/输出 Cookie、Token、Authorization 或完整响应体。
 * - 若账号/数据目录/partition 无法通过 MatrixMedia 标准规则校验，立即 fail-closed（退出非 0），绝不拼接伪造 fallback partition。
 * - 日志与输出严格脱敏：不打印原始 19 位 workId、partition 名、账号名或动态 URL/文件路径。
 * - 明确分离 candidateFields（未校验候选键）与 verifiedMetrics（未核验前恒为 null）。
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
    throw new Error("INVALID_WORK_ID: work-id must be a decimal numeric string");
  }
  return s;
}

function sanitizePathname(rawUrl) {
  let pathname = "/";
  try {
    pathname = new URL(String(rawUrl || ""), "https://creator.douyin.com").pathname;
  } catch (_) {
    const clean = String(rawUrl || "").split("?")[0].split("#")[0];
    pathname = clean.startsWith("/") ? clean : "/" + clean;
  }
  // 脱敏动态数字 ID、UUID、长十六进制/哈希/随机令牌段，仅保留静态路径结构与固定占位符
  return pathname
    .replace(/\/\d{6,}(?=\/|$)/g, "/:id")
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, "/:uuid")
    .replace(/\/[0-9a-f]{12,}(?=\/|$)/gi, "/:hash")
    .replace(/\/[A-Za-z0-9_-]{24,}(?=\/|$)/g, "/:token");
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
            sourceRule: `pattern:${metricId}`,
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

function buildSanitizedReport({ workId, partitionVerified = false, observedAt, sniffedResponses }) {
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

  const candidateFields = {
    avgImagesViewed: null,
    swipeAwayRate: null,
    captionExpandRate: null,
    coverClickRate: null,
    completionReadRate: null,
  };

  // 未经源端人工/实测核验前，verifiedMetrics 恒保持 null，绝不补 0 或混入候选键
  const verifiedMetrics = {
    avgImagesViewed: null,
    swipeAwayRate: null,
    captionExpandRate: null,
    coverClickRate: null,
    completionReadRate: null,
  };

  for (const m of matchedKeys) {
    if (candidateFields[m.metricId] === null) {
      candidateFields[m.metricId] = {
        label: m.label,
        sourceRule: m.sourceRule,
        apiPath: m.apiPath,
        valueType: m.valueType,
        matched: true,
      };
    }
  }

  return {
    schema: "douyin-note-metrics-probe/v2",
    readOnly: true,
    workIdPresent: true,
    workIdLength: safeWorkId.length,
    sourceUrlTemplate: "/creator-micro/work-management/work-detail/:workId",
    partitionVerified: Boolean(partitionVerified),
    observedAt: observedAt || formatIsoWithTimezone(new Date()),
    matchedApiPaths: Array.from(pathSet).sort(),
    candidateFields,
    verifiedMetrics,
    matchedKeyCount: matchedKeys.length,
    notes: [
      "严格脱敏：不输出原始 workId、partition 名、账号名、动态路径、Cookie、Token、请求头或完整响应体。",
      "candidateFields 仅包含固定允许字段与规则占位符（不回传动态 JSON 键名或路径），verifiedMetrics 在源端核验前恒保持 null；缺失指标绝不补 0。",
      "视频播放时长等非图文指标已显式排除。",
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

/**
 * 严格遵循 MatrixMedia 账号 partition 解析规则；无法校验时立即 fail-closed 抛错，
 * 绝不拼接伪造 fallback partition。
 */
function verifyUserDataBinding(actualUserData, expectedUserData, fsImpl = fs) {
  const actual = String(actualUserData || "").trim();
  const expected = String(expectedUserData || "").trim();
  if (!actual || !expected) {
    throw new Error("UNVERIFIED_USER_DATA_DIR: actual and expected MatrixMedia userData dir must both be provided");
  }
  const normActual = path.resolve(actual);
  const normExpected = path.resolve(expected);
  if (normActual !== normExpected) {
    throw new Error("UNVERIFIED_USER_DATA_DIR: Electron userData does not match trusted MatrixMedia userData dir");
  }
  if (!fsImpl.existsSync(normActual)) {
    throw new Error("UNVERIFIED_USER_DATA_DIR: trusted MatrixMedia userData directory does not exist");
  }
  return normActual;
}

function resolvePartitionFromArgs(args, deps = null) {
  // Support legacy function-style second argument strictly as an account-record lookup callback
  const findRecord =
    typeof deps === "function"
      ? deps
      : deps && typeof deps.findAccountRecord === "function"
        ? deps.findAccountRecord
        : null;
  const buildPartition =
    deps && typeof deps.buildAccountPartition === "function"
      ? deps.buildAccountPartition
      : null;

  const rawPart = args && args.partition ? String(args.partition).trim() : "";
  const rawPhone = args && args.phone ? String(args.phone).trim() : "";

  if (!rawPart && !rawPhone) {
    throw new Error("MISSING_ACCOUNT_SELECTOR: provide --phone or verified --partition");
  }
  if (rawPart && !/^persist:[^/\\\s]+抖音$/.test(rawPart)) {
    throw new Error("UNVERIFIED_PARTITION: partition must match persist:<account>抖音");
  }

  let lookupFn = findRecord;
  let buildFn = buildPartition;
  if (!lookupFn || !buildFn) {
    try {
      if (!lookupFn) {
        const accMod = require("../src/main/services/accountLookup.js");
        lookupFn = accMod && accMod.findAccountRecordFlexible;
      }
      if (!buildFn) {
        const idMod = require("../src/shared/accountIdentity.js");
        buildFn = idMod && idMod.buildAccountPartitionOf;
      }
    } catch (_) {
      throw new Error("ACCOUNT_LOOKUP_UNAVAILABLE: cannot load findAccountRecordFlexible/buildAccountPartitionOf");
    }
  }
  if (typeof lookupFn !== "function" || typeof buildFn !== "function") {
    throw new Error("ACCOUNT_LOOKUP_UNAVAILABLE: required account verification helpers missing");
  }

  // 绝不调用 resolveTaskPartition 兜底拼接旧式分区；必须命中真实账号记录
  const record = lookupFn({
    ...(rawPhone ? { phone: rawPhone } : {}),
    ...(rawPart ? { partition: rawPart } : {}),
    pt: "抖音",
  });
  if (!record || typeof record !== "object") {
    throw new Error("UNVERIFIED_ACCOUNT_RECORD: no matching Douyin account record found");
  }
  const boundPartition = String(buildFn(record, "抖音") || "").trim();
  if (!boundPartition || !/^persist:[^/\\\s]+抖音$/.test(boundPartition)) {
    throw new Error("UNVERIFIED_ACCOUNT_PARTITION: matched record did not produce a valid Douyin partition");
  }
  if (rawPart && rawPart !== boundPartition) {
    throw new Error("UNVERIFIED_PARTITION_OWNERSHIP: provided partition does not match account record");
  }
  return boundPartition;
}

async function runElectronProbe(args) {
  const { app, BrowserWindow } = require("electron");
  const { PRELOAD_SOURCE } = require("../src/main/services/dataStats/preloadSource.js");
  const workId = validateWorkId(args.workId);
  const partition = resolvePartitionFromArgs(args);

  await app.whenReady();
  const verifiedUserData = verifyUserDataBinding(
    app.getPath("userData"),
    process.env.MATRIXMEDIA_USER_DATA || ""
  );
  const preloadFile = path.join(verifiedUserData, "data-stats", "preload-note-probe.js");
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
      throw new Error("LOGIN_REQUIRED: session not authenticated");
    }
    const rawSniffed = await win.webContents.executeJavaScript(
      "(window.__mmSniffed || []).map(x => ({ url: x && x.url, json: x && x.json }))",
      true
    );
    const report = buildSanitizedReport({
      workId,
      partitionVerified: true,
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
    const msg = String((err && err.message) || "PROBE_FAILED");
    const code = /^[A-Z0-9_]+:/.test(msg) ? msg.split(":")[0] : "PROBE_FAILED";
    console.error(JSON.stringify({ success: false, code }));
    process.exit(1);
  });
}

module.exports = {
  TARGET_METRIC_KEYS,
  EXCLUDED_KEY_PATTERN,
  validateWorkId,
  sanitizePathname,
  formatIsoWithTimezone,
  scanCandidateMetrics,
  buildSanitizedReport,
  verifyUserDataBinding,
  resolvePartitionFromArgs,
};

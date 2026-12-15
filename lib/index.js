/**
 * dsh-usage-report — 全局 token 用量与费用统计。
 *
 * 数据源：$DSH_HOME/sessions/<workspace>/session.*.jsonl(.zstd) 里的 assistant/message
 * 记录（每条模型请求一条，带 inputTokens / cacheReadTokens / outputTokens），
 * 以及 request/context 记录里的 provider 与 model。
 *
 * 定价：provider → model → 内置档位 三级查找，全部落空时该请求只统计 token、
 * 不计费，并在 unpriced 里列出，交给设置页手填单价。
 * 单价存储：$DSH_HOME/storages/usage/prices.json（设置页写入，可手工编辑）。
 *
 * 端点（都过 connection.admit 鉴权）：
 *   GET  /plugins/dsh-usage/summary
 *   POST /plugins/dsh-usage/prices   {provider?, model, miss, hit?, out, clear?}
 *
 * 说明：会话日志只记录 provider 与 model，不记录 base_url，也不记录用了哪把凭据。
 * 因此不同 base_url 的同名路由在当前日志格式下无法区分；需要区分时，
 * 让每条路由使用不同的 provider（自定义适配器）或在 prompt/命名上自行区分。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, basename, dirname } from "node:path";
import { homedir } from "node:os";
import { zstdDecompressSync, gunzipSync } from "node:zlib";
import { installUsageTracker } from "./tracker.js";

const SUMMARY_ROUTE = "/plugins/dsh-usage/summary";
const PRICES_ROUTE = "/plugins/dsh-usage/prices";
const MAX_BODY_BYTES = 64 * 1024;

// ── 内置价目表（USD / 1M tokens），来源：api-docs.deepseek.com/quick_start/pricing
const BUILTIN_TIERS = {
  flash: { hitPeak: 0.006, hitOff: 0.003, missPeak: 0.3, missOff: 0.15, outPeak: 1.2, outOff: 0.6, currency: "usd" },
  pro: { hitPeak: 0.044, hitOff: 0.022, missPeak: 1.32, missOff: 0.66, outPeak: 3.96, outOff: 1.98, currency: "usd" },
};

const MODEL_TIER = {
  "deepseek-flash": "flash",
  "deepseek-v4-flash": "flash",
  "deepseek-v4-flash-vision-exp": "flash",
  "deepseek-v4-pro": "pro",
  "deepseek-pro": "pro",
};

// 高峰时段（UTC，周一至周五）：01:00-04:00 与 06:00-10:00
const PEAK_UTC_HOURS = [[1, 4], [6, 10]];
const SEARCH_USD_PER_REQUEST = 0.75 / 1000;
const DAY_TZ = "Asia/Shanghai";

const dshHome = () => process.env.DSH_HOME ?? join(homedir(), ".dsh");
const storePath = () => join(dshHome(), "storages", "usage", "prices.json");
/** 旁路调用账本（tracker.js 写入）。 */
const ledgerPath = () => join(dshHome(), "storages", "usage", "ledger.jsonl");
/** tracker.js 写进会话日志的插件记录类型。 */
const USAGE_RECORD_TYPE = "plugin:dsh-usage/llm-call";

/** 归一化 purpose：空值一律归 other，避免出现无名分栏。 */
function purposeKey(value) {
  return typeof value === "string" && value.length > 0 ? value : "other";
}

/**
 * 读旁路账本，按 sessionId 分组。
 * 文件不存在（钩子没生效过）时返回空表，不报错。
 */
function readLedger() {
  const bySession = new Map();
  const path = ledgerPath();
  if (!existsSync(path)) return { bySession, rows: 0 };
  let rows = 0;
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { bySession, rows: 0 };
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec === null || typeof rec !== "object" || rec.usage === undefined) continue;
    const sessionId = typeof rec.sessionId === "string" ? rec.sessionId : "";
    const row = {
      sessionId,
      provider: typeof rec.provider === "string" ? rec.provider : "unknown",
      model: typeof rec.model === "string" ? rec.model : "unknown",
      ms: typeof rec.at === "number" ? rec.at : 0,
      input: rec.usage.inputTokens ?? 0,
      hit: rec.usage.cacheReadTokens ?? 0,
      out: rec.usage.outputTokens ?? 0,
      purpose: purposeKey(rec.purpose),
    };
    if (!bySession.has(sessionId)) bySession.set(sessionId, []);
    bySession.get(sessionId).push(row);
    rows += 1;
  }
  return { bySession, rows };
}

const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: DAY_TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const dayOf = (ms) => dayFmt.format(new Date(ms));
const hourFmt = new Intl.DateTimeFormat("en-CA", { timeZone: DAY_TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
/** 本地时区的 "YYYY-MM-DDTHH" */
const hourOf = (ms) => hourFmt.format(new Date(ms)).replace(", ", "T");

function isPeak(ms) {
  const d = new Date(ms);
  const dow = d.getUTCDay();
  if (dow === 0 || dow === 6) return false;
  const h = d.getUTCHours();
  return PEAK_UTC_HOURS.some(([from, to]) => h >= from && h < to);
}

// ── 单价存储 ───────────────────────────────────────────────────────────────
/**
 * 存储结构：
 * {
 *   "usdCny": 7.1,
 *   "tiers":   { "flash": {...}, "pro": {...} },          // 覆盖内置档位
 *   "models":  { "<model>": { hitPeak, missPeak, outPeak, ... } },  // 全局按模型
 *   "providers": { "<provider>": { "default": {...} | "flash", "models": { "<model>": {...} } } }
 * }
 */
function loadStore() {
  try {
    const parsed = JSON.parse(readFileSync(storePath(), "utf8"));
    if (parsed === null || typeof parsed !== "object") return {};
    return parsed;
  } catch {
    return {};
  }
}

function saveStore(store) {
  const file = storePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`);
}

/** 归一化一份单价：允许只给一个价（峰谷共用），补全其余字段。 */
function normalizePrice(raw) {
  if (raw === null || typeof raw !== "object") return null;
  const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  // 峰谷分别取值：只写了 miss 的旧格式两边共用，写了峰谷的保留两份。
  const missOff = num(raw.missOff) ?? num(raw.miss) ?? num(raw.missPeak);
  const outOff = num(raw.outOff) ?? num(raw.out) ?? num(raw.outPeak);
  if (missOff === undefined || outOff === undefined) return null;
  const hitOff = num(raw.hitOff) ?? num(raw.hit) ?? num(raw.hitPeak) ?? missOff;
  const missPeak = num(raw.missPeak) ?? missOff;
  const outPeak = num(raw.outPeak) ?? outOff;
  const hitPeak = num(raw.hitPeak) ?? hitOff;
  return {
    hitPeak, hitOff,
    missPeak, missOff,
    outPeak, outOff,
    // 币种：cny 的价按 usdCny 折成美元再计费，避免把人民币价当美元价
    currency: raw.currency === "cny" ? "cny" : "usd",
    // 只有峰谷价真的不同才算区分峰谷，供 UI 显示
    peakAware: hitPeak !== hitOff || missPeak !== missOff || outPeak !== outOff,
  };
}

/** 解析一份按模型/档位写的价格对象或档位名。 */
function priceFrom(entry, tiers) {
  if (entry === null || entry === undefined) return null;
  if (typeof entry === "string") {
    const tier = tiers[entry];
    return tier ? { ...tier, peakAware: true } : null;
  }
  return normalizePrice(entry);
}

/**
 * 内置档位只服务于 DeepSeek 自家的模型。别家模型的 provider 或模型名不带 deepseek 时
 * 一律不套 DeepSeek 价目表，否则 volceengine/doubao-*-pro 会被算成 v4-pro 的价。
 */
function tierNameFor(model, provider) {
  if (MODEL_TIER[model] !== undefined) return MODEL_TIER[model];
  const deepseek = /^deepseek/i.test(String(provider)) || /^deepseek/i.test(String(model));
  if (!deepseek) return undefined;
  const name = String(model).toLowerCase();
  if (name.includes("pro")) return "pro";
  if (name.includes("flash")) return "flash";
  return undefined;
}

/**
 * 四级查找：provider+model → provider 默认 → 全局 model → 内置档位名。
 * @returns { price, source }；source 供设置页显示单价来自哪一层，price 为 null 表示未定价
 */
function resolvePrice(model, provider, store) {
  const tiers = { ...BUILTIN_TIERS, ...(store.tiers ?? {}) };
  const providerEntry = store.providers?.[provider];
  const scoped = providerEntry?.models?.[model];
  const fromScoped = priceFrom(scoped, tiers);
  if (fromScoped) return { price: fromScoped, source: "provider-model" };
  const fromProvider = priceFrom(providerEntry?.default, tiers);
  if (fromProvider) return { price: fromProvider, source: "provider-default" };
  const fromModel = priceFrom(store.models?.[model], tiers);
  if (fromModel) return { price: fromModel, source: "model" };
  const tierName = tierNameFor(model, provider);
  const tier = tierName === undefined ? undefined : tiers[tierName];
  if (tier === undefined) return { price: null, source: "none" };
  return { price: { ...tier, peakAware: true }, source: `tier:${tierName}` };
}

/** 计费：单价币种为 cny 时按汇率折成美元，页面再统一换回人民币显示。 */
function costOf(row, price, usdCny) {
  if (price === null) return null;
  const peak = isPeak(row.ms);
  const amount =
    (row.hit * (peak ? price.hitPeak : price.hitOff) +
      row.input * (peak ? price.missPeak : price.missOff) +
      row.out * (peak ? price.outPeak : price.outOff)) / 1e6;
  return price.currency === "cny" ? amount / usdCny : amount;
}

// ── 会话扫描 ───────────────────────────────────────────────────────────────
const fileCache = new Map();

async function* walk(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

function readLogText(file) {
  const buf = readFileSync(file);
  if (file.endsWith(".zstd")) return zstdDecompressSync(buf).toString("utf8");
  if (file.endsWith(".gz")) return gunzipSync(buf).toString("utf8");
  return buf.toString("utf8");
}

function parseSessionFile(file) {
  const text = readLogText(file);
  const sessionId = basename(dirname(file));
  let provider = "unknown";
  let model = "unknown";
  const rows = [];
  const bypassRows = [];
  const legacyCompactions = [];
  let searchCount = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type === "request/context") {
      if (rec.data?.provider) provider = rec.data.provider;
      if (rec.data?.model) model = rec.data.model;
    } else if (rec.type === "request/header") {
      const cfg = rec.data?.header?.config;
      if (cfg?.provider) provider = cfg.provider;
      if (cfg?.model) model = cfg.model;
    } else if (rec.type === "assistant/message") {
      const usage = rec.data?.usage;
      if (!usage) continue;
      rows.push({
        sessionId,
        provider,
        model,
        ms: rec.time ?? 0,
        input: usage.inputTokens ?? 0,
        hit: usage.cacheReadTokens ?? 0,
        out: usage.outputTokens ?? 0,
        purpose: "conversation",
      });
    } else if (rec.type === USAGE_RECORD_TYPE) {
      const usage = rec.data?.usage;
      if (!usage) continue;
      bypassRows.push({
        sessionId,
        provider: typeof rec.data.provider === "string" ? rec.data.provider : provider,
        model: typeof rec.data.model === "string" ? rec.data.model : model,
        ms: rec.time ?? 0,
        input: usage.inputTokens ?? 0,
        hit: usage.cacheReadTokens ?? 0,
        out: usage.outputTokens ?? 0,
        purpose: purposeKey(rec.data.purpose),
      });
    } else if (rec.type === "compaction/summary") {
      const usage = rec.data?.usage;
      if (!usage) continue;
      legacyCompactions.push({
        sessionId,
        provider: typeof rec.data.provider === "string" ? rec.data.provider : provider,
        model: typeof rec.data.model === "string" ? rec.data.model : model,
        ms: rec.time ?? 0,
        input: usage.inputTokens ?? 0,
        hit: usage.cacheReadTokens ?? 0,
        out: usage.outputTokens ?? 0,
        purpose: "compaction",
      });
    } else if (rec.type === "web/deepseek-search-llm-request") {
      searchCount += 1;
    }
  }
  return { rows, bypassRows, legacyCompactions, searchCount };
}

const emptyBucket = () => ({ input: 0, hit: 0, out: 0, cost: 0, requests: 0, unpricedRequests: 0 });
const bumpBucket = (bucket, row, cost) => {
  bucket.input += row.input;
  bucket.hit += row.hit;
  bucket.out += row.out;
  bucket.requests += 1;
  if (cost === null) bucket.unpricedRequests += 1;
  else bucket.cost += cost;
};

/** 汇总全部会话。 */
export async function collectUsage() {
  const store = loadStore();
  const usdCny = typeof store.usdCny === "number" && store.usdCny > 0 ? store.usdCny : 7.1;
  const sessionsDir = join(dshHome(), "sessions");
  const byDay = new Map();
  const byHour = new Map();
  const byModel = new Map();
  const byProvider = new Map();
  const byPurpose = new Map();
  const hoursByModel = new Map();
  const hoursByPurpose = new Map();
  const daysByPurpose = new Map();
  const daysByModel = new Map();
  // 用途 × 模型的按天账本，键 `${purpose}\u0000${model}` → Map<day, bucket>。
  // 有了它，选中一个模型时用途拆分可以只算这个模型。
  const purposeModelDays = new Map();
  const unpriced = new Map(); // `${provider}\u0000${model}` → 未定价的 token 汇总
  const byRoute = new Map(); // `${provider}\u0000${model}` → 该路由的用量、单价与单价来源
  const total = emptyBucket();
  let sessions = 0;
  let searchRequests = 0;
  let bypassRequests = 0;
  const allRows = [];
  const ledger = readLedger();

  for await (const file of walk(sessionsDir)) {
    if (!/session\..*\.(jsonl|jsonl\.zstd|jsonl\.gz)$/.test(basename(file))) continue;
    let stat;
    try { stat = statSync(file); } catch { continue; }
    const key = `${stat.mtimeMs}:${stat.size}`;
    const cached = fileCache.get(file);
    if (!cached || cached.key !== key) {
      try {
        fileCache.set(file, { key, value: parseSessionFile(file) });
      } catch {
        continue;
      }
    }
    const parsed = fileCache.get(file).value;
    const sessionId = basename(dirname(file));
    sessions += 1;
    searchRequests += parsed.searchCount;

    // 旁路调用：会话日志里的 plugin 记录 + 本地账本里同一 sessionId 的行。
    const ledgerRows = ledger.bySession.get(sessionId) ?? [];
    if (ledgerRows.length > 0) ledger.bySession.delete(sessionId);
    const bypass = [...parsed.bypassRows, ...ledgerRows];
    if (bypass.length > 0) bypassRequests += bypass.length;
    // 有旁路记录时，compaction/summary 已被覆盖，避免重复计数。
    allRows.push(...parsed.rows, ...bypass, ...(bypass.length === 0 ? parsed.legacyCompactions : []));
  }

  // 账本里存在、但会话日志已不在的调用（会话被删或轮转）照样计入。
  for (const ledgerRows of ledger.bySession.values()) {
    bypassRequests += ledgerRows.length;
    allRows.push(...ledgerRows);
  }

  for (const row of allRows) {
    const { price, source } = resolvePrice(row.model, row.provider, store);
    const cost = costOf(row, price, usdCny);
    const routeKey = `${row.provider}\u0000${row.model}`;
    let route = byRoute.get(routeKey);
    if (route === undefined) {
      route = { provider: row.provider, model: row.model, bucket: emptyBucket(), price, source };
      byRoute.set(routeKey, route);
    }
    bumpBucket(route.bucket, row, cost);
    const day = dayOf(row.ms);
    const hour = hourOf(row.ms);
    const purpose = row.purpose ?? "conversation";
    for (const [map, mapKey] of [[byDay, day], [byHour, hour], [byModel, row.model], [byProvider, row.provider], [byPurpose, purpose]]) {
      if (!map.has(mapKey)) map.set(mapKey, emptyBucket());
      bumpBucket(map.get(mapKey), row, cost);
    }
    for (const [outer, inner] of [[hoursByModel, hour], [daysByModel, day], [hoursByPurpose, hour], [daysByPurpose, day]]) {
      const outerKey = outer === hoursByPurpose || outer === daysByPurpose ? purpose : row.model;
      const per = outer.get(outerKey) ?? new Map();
      const bucket = per.get(inner) ?? emptyBucket();
      bumpBucket(bucket, row, cost);
      per.set(inner, bucket);
      outer.set(outerKey, per);
    }
    bumpBucket(total, row, cost);
    const pmKey = `${purpose}\u0000${row.model}`;
    let pmDays = purposeModelDays.get(pmKey);
    if (pmDays === undefined) {
      pmDays = new Map();
      purposeModelDays.set(pmKey, pmDays);
    }
    let pmBucket = pmDays.get(day);
    if (pmBucket === undefined) {
      pmBucket = emptyBucket();
      pmDays.set(day, pmBucket);
    }
    bumpBucket(pmBucket, row, cost);
    if (cost === null) {
      const id = `${row.provider}\u0000${row.model}`;
      if (!unpriced.has(id)) unpriced.set(id, { provider: row.provider, model: row.model, input: 0, hit: 0, out: 0, requests: 0 });
      const entry = unpriced.get(id);
      entry.input += row.input;
      entry.hit += row.hit;
      entry.out += row.out;
      entry.requests += 1;
    }
  }

  const searchCost = searchRequests * SEARCH_USD_PER_REQUEST;
  const sorted = (map) => Object.fromEntries([...map].sort());
  const nested = (outer) => Object.fromEntries([...outer].map(([key, map]) => [key, sorted(map)]));
  const purposesByModel = {};
  for (const [key, map] of [...purposeModelDays].sort()) {
    const [purpose, model] = key.split("\u0000");
    (purposesByModel[purpose] ??= {})[model] = sorted(map);
  }
  return {
    generatedAt: new Date().toISOString(),
    timezone: DAY_TZ,
    sessions,
    requests: total.requests,
    bypassRequests,
    searchRequests,
    searchCostUsd: searchCost,
    usdCny,
    unpriced: [...unpriced.values()].sort((a, b) => b.requests - a.requests),
    // 每条 provider × model 路由：页面上的定价表按它渲染。
    routes: [...byRoute.values()]
      .map((route) => ({
        provider: route.provider,
        model: route.model,
        requests: route.bucket.requests,
        input: route.bucket.input,
        hit: route.bucket.hit,
        out: route.bucket.out,
        cost: route.bucket.cost,
        unpricedRequests: route.bucket.unpricedRequests,
        price: route.price,
        source: route.source,
      }))
      .sort((a, b) => b.requests - a.requests),
    days: sorted(byDay),
    hours: sorted(byHour),
    models: sorted(byModel),
    purposes: sorted(byPurpose),
    hoursByModel: nested(hoursByModel),
    daysByModel: nested(daysByModel),
    hoursByPurpose: nested(hoursByPurpose),
    daysByPurpose: nested(daysByPurpose),
    purposesByModel,
    providers: sorted(byProvider),
    total: { ...total, cost: total.cost + searchCost },
  };
}

// ── HTTP ───────────────────────────────────────────────────────────────────
export const name = "dsh-usage-report";
export const inject = ["webServer", "connection", "connection.authentication", "sessions"];

function sendJson(res, status, value) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function apply(ctx) {
  // 旁路调用（审查 / 标题 / 压缩）的 usage 落进会话日志，主对话不重复记。
  installUsageTracker(ctx);
  const admit = (req, res) => {
    let admission;
    try {
      admission = ctx.connection.admit(req);
    } catch {
      admission = { rejection: 401 };
    }
    if ("rejection" in admission) {
      res.writeHead(admission.rejection);
      res.end(admission.rejection === 401 ? "unauthorized" : "forbidden");
      return false;
    }
    return true;
  };

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: "exact",
        path: SUMMARY_ROUTE,
        handler: async (req, res) => {
          if (!admit(req, res)) return;
          if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405);
            res.end();
            return;
          }
          try {
            const body = JSON.stringify(await collectUsage());
            res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
            res.end(req.method === "HEAD" ? undefined : body);
          } catch (error) {
            sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
          }
        },
      }),
    "dsh-usage: summary route",
  );

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: "exact",
        path: PRICES_ROUTE,
        handler: async (req, res) => {
          if (!admit(req, res)) return;
          if (req.method !== "POST") {
            res.writeHead(405);
            res.end();
            return;
          }
          try {
            const payload = JSON.parse(await readBody(req));
            const store = loadStore();
            // 汇率单独一条：{usdCny: 7.2}
            if (payload.usdCny !== undefined) {
              const rate = Number(payload.usdCny);
              if (!Number.isFinite(rate) || rate <= 0) throw new Error("usdCny must be a positive number");
              store.usdCny = rate;
              saveStore(store);
              sendJson(res, 200, { ok: true, store });
              return;
            }
            const model = typeof payload.model === "string" ? payload.model.trim() : "";
            const provider = typeof payload.provider === "string" && payload.provider !== "unknown" ? payload.provider.trim() : "";
            if (model === "") throw new Error("model is required");
            if (payload.clear === true) {
              if (provider !== "" && store.providers?.[provider]?.models) delete store.providers[provider].models[model];
              if (store.models) delete store.models[model];
              saveStore(store);
              sendJson(res, 200, { ok: true, store });
              return;
            }
            const price = normalizePrice(payload);
            if (price === null) throw new Error("miss (input, cache-miss) and out (output) prices are required");
            const scoped = {
              hitPeak: price.hitPeak, hitOff: price.hitOff,
              missPeak: price.missPeak, missOff: price.missOff,
              outPeak: price.outPeak, outOff: price.outOff,
              currency: price.currency,
            };
            if (provider !== "") {
              store.providers ??= {};
              store.providers[provider] ??= {};
              store.providers[provider].models ??= {};
              store.providers[provider].models[model] = scoped;
            } else {
              store.models ??= {};
              store.models[model] = scoped;
            }
            saveStore(store);
            sendJson(res, 200, { ok: true, store });
          } catch (error) {
            sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
          }
        },
      }),
    "dsh-usage: prices route",
  );
}

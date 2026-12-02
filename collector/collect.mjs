#!/usr/bin/env node
import { readFileSync, existsSync, writeFileSync, renameSync, openSync, closeSync, fsyncSync } from "fs";
import { homedir } from "os";
import { join, dirname } from "path";
import { execFileSync } from "child_process";
import { fileURLToPath } from "url";
import { refreshClaudeTokenIfNeeded, CLAUDE_CREDENTIALS_PATH } from "./claude-token.mjs";
import { refreshOpenAITokenIfNeeded } from "./chatgpt-token.mjs";
import { fetchQwenTokenPlan, resolveQwenApiKey } from "./qwen-token.mjs";
import { ALI_APIS, aliCall, resolveAliSecToken, verifyAliCookie, writeSettingsAtomic } from "./ali-session.mjs";
import { grabAliCookieFromBrowser } from "./cdp-cookies.mjs";
import { ZAI_WINDOW_NAMES, zaiLimitWindow, zaiRemainingPercent, parseZaiSubscription, isConstantAntigravityReport, parseAnthropicOAuthUsage, isoFrom, filterAntigravityDisplayEntries, renameAntigravityDisplayEntries, antigravityG4ArgonUnavailable } from "./quota-parsers.mjs";
import { probeGooglePlan, antigravityPlaceholderMessage } from "./google-plan.mjs";
import { resolveAndSyncOpenCodeGoKey } from "./opencode-go-key.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// Stack data dir (settings.json, and plain-node state.json fallback). The
// collector container mounts the stack data dir at /data; plain-node runs
// keep the historical collector/../data layout.
const DATA_DIR = process.env.AIUD_DATA_DIR || join(HERE, "..", "data");

function readParentEnv() {
  try {
    return readFileSync(join(HERE, "..", ".env"), "utf8").split("\n");
  } catch {
    return [];
  }
}

function envValue(lines, name) {
  const m = lines.map(l => l.trim()).filter(Boolean).find(l => l.startsWith(name + "="));
  return m ? m.slice(name.length + 1).trim() : "";
}

const AUTH_FILE = process.env.AIUD_AUTH_FILE || join(homedir(), ".local", "share", "opencode", "auth.json");
const INGEST_URL = process.env.AIUD_INGEST_URL || "http://127.0.0.1:8099/api/ingest";
const ZAI_URL = "https://api.z.ai/api/monitor/usage/quota/limit";
const ZAI_SUB_URL = "https://api.z.ai/api/biz/subscription/list";
const GO_URL = "https://opencode.ai/zen/go/v1/usage";
const RADEON_LOAD_URL = process.env.AIUD_RADEON_LOAD_URL || "https://developer.amd.com.cn/radeon/api/tokenfactory/load";
const CLI_BIN = process.env.AIUD_CLI_BIN || join(HERE, "node_modules", ".bin", "opencode-quota");
// bailian-cli carries the token-plan usage API (Qwen percentages) on the
// main-account AccessKey; its config lives in the stack data dir via
// BAILIAN_CONFIG_DIR, so the credential never leaves khpi5. Configured by
// collector/qwen-openapi-setup.sh — see DECISIONS.md.
const BL_BIN = process.env.AIUD_BL_BIN || "/usr/local/bin/bl";
// Cron PATH (/usr/bin:/bin) lacks ~/.local/bin and /usr/local/bin, where the claude
// binary lives — without it opencode-quota reports auth_status=unknown, skips the
// live quota probe entirely, and the provider vanishes from the dashboard. The CLI
// is therefore ALWAYS spawned with an augmented PATH, whatever env invoked us.
const CLI_PATH = [
  join(homedir(), ".local", "bin"),
  "/usr/local/bin",
  process.env.PATH || "/usr/bin:/bin",
].join(":"); // ":" = PATH delimiter (not path.sep)
// cron does not source .env — fall back to the stack .env file for AIUD_* overrides
const DASHBOARD_URL = process.env.AIUD_DASHBOARD_URL || envValue(readParentEnv(), "AIUD_DASHBOARD_URL") || "http://localhost:8099";
const COLLECTOR_NAME = process.env.AIUD_COLLECTOR_NAME || envValue(readParentEnv(), "AIUD_COLLECTOR_NAME") || "collector";
const REQ_TIMEOUT_MS = 20000;

const GO_WINDOW_NAMES = { rolling: "Last 5 hours", weekly: "This week", monthly: "This month" };
const PROVIDER_LABELS = {
  anthropic: "Claude",
  openai: "ChatGPT",
  zai: "Z.ai",
  "opencode-go": "OpenCode Go",
  "google-antigravity": "Gemini · Antigravity",
  "alibaba-coding-plan": "Qwen",
  "radeon-cloud": "Radeon Cloud",
};
// google-antigravity covers the whole Google AI plan (Gemini + Claude model
// windows) with the existing Antigravity OAuth login; google-gemini-cli and
// google-agy are deliberately NOT probed (2026-08-30: gemini-cli needs a
// separate plugin+login for data antigravity already returns, agy has no
// account).
const STATUS_PROVIDERS = ["anthropic", "openai", "google-antigravity"];
const ALERT_THRESHOLD_DEFAULT = 15;
const TG_API = "https://api.telegram.org";

function readAuth() {
  try {
    return JSON.parse(readFileSync(AUTH_FILE, "utf8"));
  } catch {
    return {};
  }
}

function readIngestKey() {
  if (process.env.INGEST_KEY) return process.env.INGEST_KEY;
  try {
    const env = readFileSync(join(HERE, "..", ".env"), "utf8");
    const m = env.split("\n").map(l => l.trim()).filter(Boolean).find(l => l.startsWith("INGEST_KEY="));
    return m ? m.slice("INGEST_KEY=".length) : "";
  } catch {
    return "";
  }
}

function apiKey(auth, id) {
  const e = auth[id];
  if (!e) return null;
  if (e.type === "api" && typeof e.key === "string" && e.key) return e.key;
  if (e.type === "oauth" && typeof e.access === "string" && e.access) return { oauth: e.access };
  return null;
}

async function getJson(url, headers, okStatus, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs || REQ_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    if (res.status !== (okStatus || 200)) {
      return { error: `HTTP ${res.status}: ${text.slice(0, 160)}` };
    }
    return { body };
  } catch (e) {
    return { error: String(e.message || e).slice(0, 160) };
  } finally {
    clearTimeout(t);
  }
}

function pctEntry(name, percentRemaining, resetAtIso, window) {
  return { name, renderType: "percent", percentRemaining: Math.round(percentRemaining), resetAt: resetAtIso, window };
}

// "A", "A & B", "A, B & C" — the card note's list of catalogue-sourced models.
function joinLabels(labels) {
  const list = (labels || []).filter(Boolean);
  if (list.length <= 1) return list[0] || "";
  return `${list.slice(0, -1).join(", ")} & ${list[list.length - 1]}`;
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// The subscription endpoint returns a local calendar date, so format the
// YYYY-MM-DD text directly instead of passing it through Date (which would
// shift the day for anyone west of the console's timezone).
function formatZaiRenewal(sub) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(sub.nextRenewDate || "");
  const date = m ? `${Number(m[3])} ${MONTH_NAMES[Number(m[2]) - 1] || m[2]} ${m[1]}` : sub.nextRenewDate;
  const cycle = sub.billingCycle === "annually" ? "annual" : sub.billingCycle;
  const parts = [date];
  if (cycle) parts.push(cycle);
  if (!sub.autoRenew) parts.push("auto-renew off");
  return parts.join(" · ");
}

async function fetchZai(auth) {
  const key = apiKey(auth, "zai-coding-plan");
  if (!key || typeof key === "object") return { status: "unavailable" };
  const [result, subResult] = await Promise.all([
    getJson(ZAI_URL, {
      Authorization: key,
      "User-Agent": "OpenCode-Quota-Toast/1.0",
      "Content-Type": "application/json",
    }),
    getJson(ZAI_SUB_URL, { Authorization: key, Accept: "application/json" }),
  ]);
  if (result.error) return { status: "error", error: "Z.ai API error " + result.error };
  const limits = result.body?.data?.limits ?? result.body?.limits;
  if (!Array.isArray(limits) || !limits.length) return { status: "error", error: "Z.ai API error: no limits in response" };
  const entries = [];
  const unmapped = [];
  for (const limit of limits) {
    const win = zaiLimitWindow(limit);
    if (!win) {
      unmapped.push(`${limit?.type ?? "?"}/${limit?.unit ?? "?"}`);
      continue;
    }
    const percentRemaining = zaiRemainingPercent(limit);
    if (percentRemaining == null) {
      unmapped.push(`${limit?.type ?? "?"}/${limit?.unit ?? "?"} (no percentage)`);
      continue;
    }
    const resetIso = isoFrom(limit.nextResetTime);
    entries.push(pctEntry(ZAI_WINDOW_NAMES[win], percentRemaining, resetIso, win));
  }
  // The plan renamed its limit rows once already and dropped the MCP window with
  // it, so any window we can read is a live card: name what the account does not
  // expose in the note instead of downgrading the whole provider.
  if (!entries.length) {
    return { status: "error", error: "Z.ai API error: no usable windows (saw " + (unmapped.join(", ") || "no limit rows") + ")" };
  }
  const planRow = typeof result.body?.data?.level === "string"
    ? [{ name: "Plan level", renderType: "value", value: result.body.data.level }]
    : [];
  // Billing renewal is a bonus: a failed subscription call must not blank a
  // card whose live quota windows were read fine.
  const renewal = subResult && !subResult.error ? parseZaiSubscription(subResult.body) : null;
  const renewalRow = renewal
    ? [{ name: "Billing renewal", renderType: "value", value: formatZaiRenewal(renewal) }]
    : [];
  const missing = unmapped.length ? " · unmapped limit rows: " + unmapped.join(", ") : "";
  return { status: "ok", label: "Z.ai", entries: [...planRow, ...renewalRow, ...entries], note: "windows: " + entries.map(e => e.name).join(", ") + missing };
}

async function fetchOpenCodeGo(key) {
  if (!key || typeof key !== "string") return { status: "unavailable" };
  const result = await getJson(GO_URL, { Authorization: "Bearer " + key, Accept: "application/json" });
  if (result.error) return { status: "error", error: "OpenCode Go API error " + result.error };
  const usage = result.body?.usage;
  if (!usage) return { status: "error", error: "Invalid OpenCode Go API response: usage missing" };
  const entries = [];
  const missing = [];
  const limited = [];
  for (const win of ["rolling", "weekly", "monthly"]) {
    const w = usage[win];
    if (!w || typeof w.percent !== "number") {
      missing.push(`${win}: ${w?.status ?? "missing"}`);
      continue;
    }
    const resetIso = isoFrom(w.resetsAt);
    if (w.status !== "ok") {
      // A rate-limited monthly window is an exhausted allowance, not a probe
      // failure: the API still returned a valid percentage and reset time.
      entries.push({ ...pctEntry(GO_WINDOW_NAMES[win], 100 - w.percent, resetIso, win), name: GO_WINDOW_NAMES[win] + " (limited)", limited: true });
      limited.push(GO_WINDOW_NAMES[win]);
      continue;
    }
    entries.push(pctEntry(GO_WINDOW_NAMES[win], 100 - w.percent, resetIso, win));
  }
  const notes = [];
  if (limited.length) notes.push(`${limited.join(", ")} cap reached (rate-limited)`);
  if (missing.length) notes.push(`unavailable: ${missing.join("; ")}`);
  if (entries.length && missing.length) {
    return { status: "partial", label: "OpenCode Go", entries, error: "OpenCode Go API error: " + missing.join("; "), ...(notes.length ? { note: notes.join(" · ") } : {}) };
  }
  if (!entries.length) {
    return { status: "error", error: "OpenCode Go API error: " + (missing.length ? missing.join("; ") : "no usage windows") };
  }
  return { status: "ok", label: "OpenCode Go", entries, ...(notes.length ? { note: notes.join(" · ") } : {}) };
}

async function fetchRadeonLoad() {
  const result = await getJson(RADEON_LOAD_URL, undefined, undefined, 45000);
  if (result.error) return { status: "error", error: "Radeon Cloud load API error " + result.error };
  const models = result.body && result.body.models;
  if (!models || typeof models !== "object") return { status: "error", error: "Radeon Cloud load API error: no models in response" };
  const entries = [];
  for (const [id, m] of Object.entries(models)) {
    const u = Number(m && m.utilization);
    if (!Number.isFinite(u)) continue;
    entries.push({
      name: id,
      renderType: "load",
      state: String((m && m.state) || ""),
      label: String((m && m.label) || ""),
      utilization: Math.round(u * 10) / 10,
    });
  }
  if (!entries.length) return { status: "error", error: "Radeon Cloud load API error: no usable model loads" };
  entries.sort((a, b) => b.utilization - a.utilization);
  // Repeat the feed's own scope word. It read "fleet" until at least
  // 2026-10-30 and "gateway" on 2026-11-24; a hard-coded label goes stale
  // silently when AMD changes what the figures measure.
  const scope = typeof result.body.scope === "string" && result.body.scope.trim()
    ? result.body.scope.trim().toLowerCase() + " "
    : "";
  return { status: "ok", label: "Radeon Cloud", entries, note: `${scope}load (utilization %) · public Token Factory feed` };
}

function aliFindContaining(value, keys) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = aliFindContaining(item, keys);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === "object") {
    if (keys.some(k => value[k] !== undefined)) return value;
    for (const item of Object.values(value)) {
      const found = aliFindContaining(item, keys);
      if (found) return found;
    }
  }
  return null;
}

function aliPercent(raw) {
  const n = typeof raw === "string" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isFinite(n)) return null;
  if (n >= 0 && n <= 1) return Math.round(n * 1000) / 10;
  return Math.round(n * 10) / 10;
}

// Real percentage windows from the Alibaba token-plan usage API. The cookie is
// maintained automatically (keepalive merge + browser-profile refresh/export);
// when it is dead or absent the key probe below takes over silently.
async function fetchQwen(cookie) {
  if (!cookie) return { status: "unavailable" };
  if (/[^\x20-\x7E]/.test(cookie)) {
    return { status: "error", error: "Cookie contains non-ASCII characters — re-copy via right-click → Copy as cURL and paste in Settings." };
  }
  const secToken = await resolveAliSecToken(cookie);
  const usage = await aliCall(ALI_APIS.usage, cookie, secToken);
  if (usage.error) {
    if (/NotLogined|NeedLogin/i.test(usage.error)) {
      return { status: "unavailable", error: "console session expired" };
    }
    return { status: "error", error: "Alibaba API error " + usage.error };
  }
  const usageObj = usage.json && aliFindContaining(usage.json, ["per5HourPercentage", "per1WeekPercentage", "per1MonthPercentage"]);
  if (!usageObj) return { status: "error", error: "Alibaba API error: no usage windows in response" };
  const entries = qwenEntriesFromUsage(usageObj);
  if (!entries.length) return { status: "error", error: "Alibaba API error: usage windows empty" };
  return { status: "ok", label: "Qwen", entries, note: "live percentages via console session" };
}

// Token-plan percentages via the console gateway, using the same access token
// bailian-cli maintains. The percentages are USED fractions plus reset times
// in epoch ms. Since 2026-09-24 Alibaba answers the personal token-plan usage
// API with a MONTHLY window (per1MonthPercentage/per1MonthResetTime) that
// bailian-cli 2.0.1 does not parse — its `usage token-plan` prints `{}` — so
// the collector calls the gateway directly and parses every window it gets.
// bl still runs as the token refresher: on auth failure its invocation
// regenerates the console token from the stored AccessKey and persists it to
// config.json, after which the direct call is retried once.
const BL_USAGE_API = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage";
const BL_GATEWAY_URL = "https://bailian-singapore-cs.alibabacloud.com/cli/api.json?action=IntlBroadScopeAspnGateway&product=sfm_bailian&api=" +
  encodeURIComponent(BL_USAGE_API);

function readBlAccessToken() {
  const dir = process.env.BAILIAN_CONFIG_DIR;
  if (!dir) return "";
  try {
    const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    return typeof cfg.access_token === "string" ? cfg.access_token : "";
  } catch {
    return "";
  }
}

// Wire format mirrors what bailian-cli sends (captured 2026-09-24): a
// form-urlencoded body whose `params` field is the JSON envelope — a raw JSON
// body makes the gateway answer with an HTML error page instead of data.
async function blUsageDirect(token) {
  const body = new URLSearchParams({
    params: JSON.stringify({
      Api: BL_USAGE_API,
      V: "1.0",
      Data: {
        cornerstoneParam: {
          protocol: "V2",
          console: "ONE_CONSOLE",
          productCode: "p_efm",
          switchUserType: 3,
          consoleSite: "BAILIAN_ALIYUN",
        },
      },
    }),
    region: "ap-southeast-1",
  });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQ_TIMEOUT_MS);
  try {
    const res = await fetch(BL_GATEWAY_URL, {
      method: "POST",
      headers: { Accept: "*/*", "Content-Type": "application/x-www-form-urlencoded", Authorization: "Bearer " + token },
      body,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!json) return { error: "HTTP " + res.status + " non-JSON response" };
    const data = json?.data;
    if (data?.success === false) {
      return { error: String(data?.errorCode || data?.errorMsg || "gateway error").slice(0, 160) };
    }
    const inner = data?.DataV2?.data;
    if (!inner || inner.success !== true) {
      return { error: String(inner?.code || inner?.msg || data?.errorCode || data?.errorMsg || json?.message || "gateway error").slice(0, 160) };
    }
    return { usage: (inner.data && typeof inner.data === "object") ? inner.data : {} };
  } catch (e) {
    return { error: String(e.message || e).slice(0, 160) };
  } finally {
    clearTimeout(timer);
  }
}

function qwenEntriesFromUsage(usageObj) {
  const entries = [];
  const windows = [
    ["per5HourPercentage", "per5HourResetTime", "Last 5 hours", "5h"],
    ["per1WeekPercentage", "per1WeekResetTime", "This week", "weekly"],
    ["per1MonthPercentage", "per1MonthResetTime", "This month", "monthly"],
  ];
  for (const [pctKey, resetKey, name, win] of windows) {
    const pct = aliPercent(usageObj[pctKey]);
    if (pct == null) continue;
    entries.push(pctEntry(name, 100 - pct, usageObj[resetKey] ? new Date(usageObj[resetKey]).toISOString() : undefined, win));
  }
  return entries;
}

// The token-plan API currently publishes one monthly window. Show the used
// fraction alongside the remaining hero so a full 100% bar reads as "unused",
// not as a placeholder, and name the single window in the note.
const QWEN_MONTHLY_NOTE = "Monthly token plan · Alibaba reports one monthly window";

function qwenWithUsage(entries) {
  const monthly = entries.find(e => e.window === "monthly" && typeof e.percentRemaining === "number");
  if (!monthly) return { status: "ok", label: "Qwen", entries, note: "Token-plan usage via AccessKey gateway" };
  const used = Math.max(0, Math.min(100, 100 - monthly.percentRemaining));
  return {
    status: "ok",
    label: "Qwen",
    entries: [...entries, { name: "Used this month", renderType: "value", value: Math.round(used) + "%" }],
    note: entries.length === 1 ? QWEN_MONTHLY_NOTE : "Token-plan usage via AccessKey gateway",
  };
}

function runBlTokenPlan() {
  try {
    return execFileSync(BL_BIN, ["usage", "token-plan", "--output", "json"], {
      encoding: "utf8",
      timeout: 60000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PATH: CLI_PATH, DO_NOT_TRACK: "1" },
    });
  } catch (e) {
    return null;
  }
}

async function fetchQwenCli() {
  if (!process.env.BAILIAN_CONFIG_DIR) return { status: "unavailable", error: "bailian-cli not configured" };
  if (!existsSync(BL_BIN)) return { status: "unavailable", error: "bailian-cli binary not found at " + BL_BIN };
  let lastError = "no console access token in config";
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt === 1) {
      // Side effect first: bl regenerates the console token from the AK/SK on
      // expiry and persists it; its own stdout may also carry windows once a
      // future bl release parses the monthly field.
      const out = runBlTokenPlan();
      if (out) {
        try {
          const parsed = JSON.parse(out);
          if (parsed && !parsed.error) {
            const entries = qwenEntriesFromUsage(parsed);
            if (entries.length) return qwenWithUsage(entries);
          }
        } catch {}
      }
    }
    const token = readBlAccessToken();
    if (!token) {
      if (attempt === 0) continue;
      break;
    }
    const r = await blUsageDirect(token);
    if (r.error) {
      lastError = r.error;
      if (attempt === 0) continue; // retry once on attempt 1 after refreshing via bl
      break;
    }
    const entries = qwenEntriesFromUsage(r.usage);
    if (!entries.length) { lastError = "usage response has no windows"; break; }
    return qwenWithUsage(entries);
  }
  return { status: "unavailable", error: "bailian gateway: " + lastError };
}

const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const ANTHROPIC_BETA_HEADER = "oauth-2025-04-20";

function readClaudeAccessToken(auth) {
  try {
    const cred = JSON.parse(readFileSync(CLAUDE_CREDENTIALS_PATH, "utf8"));
    const tok = cred?.claudeAiOauth?.accessToken || cred?.oauth?.accessToken || cred?.accessToken;
    if (typeof tok === "string" && tok.trim()) return tok.trim();
  } catch {}
  const oa = auth?.anthropic;
  if (oa?.type === "oauth" && typeof oa.access === "string" && oa.access.trim()) {
    return oa.access.trim();
  }
  return "";
}

async function fetchAnthropicDirect(auth) {
  const token = readClaudeAccessToken(auth);
  if (!token) return { status: "unavailable" };
  const result = await getJson(ANTHROPIC_USAGE_URL, {
    Authorization: "Bearer " + token,
    "anthropic-beta": ANTHROPIC_BETA_HEADER,
    Accept: "application/json",
  });
  if (result.error) {
    return { status: "error", error: "Anthropic API error " + result.error };
  }
  const parsed = parseAnthropicOAuthUsage(result.body);
  if (!parsed) return { status: "unavailable" };
  return parsed;
}

function runStatusCli(providerId) {
  if (!existsSync(CLI_BIN)) return { error: "opencode-quota CLI not found at " + CLI_BIN };
  const childEnv = { ...process.env, PATH: CLI_PATH };
  try {
    const args = ["status", "--provider", providerId];
    const out = execFileSync(CLI_BIN, args, {
      encoding: "utf8",
      timeout: 90000,
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv,
    });
    if (process.env.AIUD_DEBUG_DUMP) {
      try {
        writeFileSync(`/tmp/aiud-cli-${providerId}.out`, out);
        const dbg = execFileSync("sh", ["-c", 'echo "PATH=$PATH"; command -v claude || echo NO_CLAUDE_ON_CHILD_PATH'], {
          encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"], env: childEnv,
        });
        writeFileSync(`/tmp/aiud-cli-${providerId}.envdbg`, dbg);
      } catch {}
    }
    return { text: out };
  } catch (e) {
    return { error: String(e.stderr || e.message || e).slice(0, 200) };
  }
}

function parseStatus(text) {
  const providers = {};
  let section = null;
  const lines = text.split("\n");
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    const secMatch = /^([a-z0-9_-]+):$/.exec(line);
    if (secMatch) {
      section = secMatch[1];
      if (!providers[section]) providers[section] = [];
      continue;
    }
    if (!section) continue;
    const m = /^\s*-\s*(.+?):\s*(.*)$/.exec(line);
    if (m) providers[section].push({ key: m[1].trim(), value: m[2].trim() });
  }
  return providers;
}

// Per-model windows from the google-antigravity probe (opencode-quota
// googleModels config): each model gets its own 5-hour allowance on the
// Google AI plan. Map the CLI's display names to stable window ids so the
// dashboard can sort and dedupe them.
const AGY_MODEL_WINDOWS = {
  "G4Argon": "agy-g4argon", "G3Pro": "agy-g3pro", "G3Flash": "agy-g3flash", "Claude": "agy-claude",
  "G3Image": "agy-g3image",
};

function entriesFromStatusSection(section) {
  const entries = [];
  const errors = [];
  let probe = null;
  for (const { key, value } of section) {
    if (key === "live_fetch_error" || key === "live_error_1") errors.push(value);
    if (key === "live_probe") probe = value;
    if (key === "message" && /error/i.test(value)) errors.push(value.slice(0, 200));
    const pe = /^(.*?)\s+percent_remaining=(\d+)(?:\.\d+)?(?:\s+reset_at=(\S+))?/.exec(value);
    if (pe) {
      let name = pe[1];
      name = name.replace(/^live_entry_\d+:\s*/, "").replace(/:$/, "").trim();
      const modelWindow = AGY_MODEL_WINDOWS[name];
      const window = modelWindow || (/weekly/i.test(name) ? "weekly" : /monthly/i.test(name) ? "monthly" : "5h");
      const resetAt = pe[3] && pe[3] !== "(none)" ? pe[3] : undefined;
      entries.push(pctEntry(name, Number(pe[2]), resetAt, window));
    }
  }
  if (entries.length) return { entries, status: probe === "error" || errors.length ? "partial" : "ok", error: errors[0] };
  if (errors.length || probe === "error") return { status: "error", error: errors[0] || "quota probe failed" };
  return null;
}

function fetchFromStatus(providerId, section) {
  const parsed = entriesFromStatusSection(section);
  if (!parsed) return { status: "unavailable" };
  return { ...parsed, label: providerId };
}

// Alert-dedupe + 429 cooldown state. Container: AIUD_STATE_FILE env points at
// the data volume. Plain node: data dir keeps it out of the source tree.
const STATE_FILE = process.env.AIUD_STATE_FILE || join(DATA_DIR, "collector-state.json");
const ANTHROPIC_429_COOLDOWN_MS = 30 * 60 * 1000;

function readState() {
  try {
    const state = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("invalid state");
    validateAlertState(state);
    return state;
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error("Collector state could not be read; refusing to reset alert history");
  }
}

function validateAlertState(state) {
  const object = value => value && typeof value === "object" && !Array.isArray(value);
  const record = value => {
    if (!object(value)) throw new Error("invalid alert record");
    if (value.stages !== undefined) {
      if (!object(value.stages)) throw new Error("invalid stages");
      for (const [level, receipt] of Object.entries(value.stages)) {
        if (!Number.isFinite(Number(level)) || Number(level) < 0 || Number(level) > 100) throw new Error("invalid stage");
        if (typeof receipt === "string" || receipt === true) continue;
        if (!object(receipt) || Object.entries(receipt).some(([channel, stamp]) => !["telegram", "webhook"].includes(channel) || typeof stamp !== "string")) throw new Error("invalid receipt");
      }
    }
  };
  if (state.alerts !== undefined) {
    if (!object(state.alerts)) throw new Error("invalid alerts");
    Object.values(state.alerts).forEach(record);
  }
  if (state.alertWindows !== undefined) {
    if (!object(state.alertWindows)) throw new Error("invalid windows");
    for (const windows of Object.values(state.alertWindows)) {
      if (!object(windows)) throw new Error("invalid provider windows");
      Object.values(windows).forEach(record);
    }
  }
  if (state.rolloverAlerts !== undefined) {
    if (!object(state.rolloverAlerts)) throw new Error("invalid rollover alerts");
    Object.values(state.rolloverAlerts).forEach(record);
  }
}

function writeState(state) {
  const temporary = STATE_FILE + ".tmp-" + process.pid;
  writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flush: true });
  renameSync(temporary, STATE_FILE);
  const directory = openSync(dirname(STATE_FILE), "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

function readDashboardSettings() {
  try {
    return JSON.parse(readFileSync(join(DATA_DIR, "settings.json"), "utf8"));
  } catch {
    return {};
  }
}

function readAlertConfig() {
  const lines = readParentEnv();
  const dashSettings = readDashboardSettings();
  const dash = dashSettings.telegram || {};
  const webhook = dashSettings.webhook || {};
  const threshold = Number(dash.threshold ?? envValue(lines, "AIUD_ALERT_THRESHOLD") ?? ALERT_THRESHOLD_DEFAULT);
  return {
    enabled: dash.enabled === false ? false : envValue(lines, "AIUD_ALERT_ENABLED") !== "false",
    threshold: Number.isFinite(threshold) && threshold > 0 ? threshold : ALERT_THRESHOLD_DEFAULT,
    token: dash.token || envValue(lines, "AIUD_TG_BOT_TOKEN"),
    chatId: dash.chatId || envValue(lines, "AIUD_TG_CHAT_ID"),
    webhookUrl: webhook.url || envValue(lines, "AIUD_WEBHOOK_URL"),
    rolloverEnabled: dash.rolloverEnabled !== false && envValue(lines, "AIUD_ROLLOVER_ENABLED") !== "false",
  };
}

function readBotState() {
  try {
    const parsed = JSON.parse(readFileSync(join(DATA_DIR, "bot-state.json"), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function tightestEntry(providers) {
  const out = [];
  for (const [id, r] of Object.entries(providers)) {
    if (!r || !Array.isArray(r.entries)) continue;
    let best = null;
    for (const e of r.entries) {
      if (!e || e.renderType !== "percent" || typeof e.percentRemaining !== "number") continue;
      if (id === "google-antigravity") {
        // Default Gemini allowance to G3Flash / non-Claude
        if (/claude|gpt|3p/i.test(`${e.name} ${e.window}`)) continue;
      }
      if (!best || e.percentRemaining < best.percentRemaining) best = e;
    }
    if (best) out.push({ id, label: PROVIDER_LABELS[id] || r.label || id, entry: best });
  }
  return out;
}

function windowDurationHours(entry) {
  if (!entry) return 0;
  const win = String(entry.window || "").toLowerCase();
  const name = String(entry.name || "").toLowerCase();
  if (win === "monthly" || /month/i.test(name)) return 24 * 30; // 720h
  if (win === "weekly" || /week/i.test(name)) return 24 * 7;   // 168h
  if (win === "daily" || /day/i.test(name)) return 24;         // 24h
  // Antigravity's per-model buckets (agy-claude, agy-g3flash, agy-g3image,
  // agy-g4hydrogen, agy-g4neon, agy-g4carbon) are 5h rolling windows: when unused, Google stamps reset =
  // sample_time + 5h, so treating any of them as durable causes a ~12h rollover
  // alert every ~2h as the reset drifts. Only Argon (when the summary still
  // publishes its weekly group) and the plan-level Gemini weekly bucket are
  // durable Antigravity rollover windows; agy-g4argon-5h is the catalogue's
  // shared 5h bucket and must stay short.
  if (/^agy-gemini-weekly$/.test(win)) return 24 * 7;
  if (/^agy-g4argon$/.test(win)) return 24 * 7;                // Argon summary is weekly
  return 5; // 5h, rolling, agy-claude/g3flash/g3image/g4hydrogen/g4neon, etc.
}

function longestPeriodEntries(providers) {
  const out = [];
  for (const [id, r] of Object.entries(providers)) {
    if (!r || !Array.isArray(r.entries)) continue;
    let best = null;
    let bestHours = 0;
    for (const e of r.entries) {
      if (!e || e.renderType !== "percent" || typeof e.percentRemaining !== "number") continue;
      if (id === "google-antigravity" && /claude|gpt|3p/i.test(`${e.name} ${e.window}`)) continue;
      // Only a window with something left can trigger a use-it-or-lose-it
      // warning. This also lets a shorter non-empty window win when the
      // longest window is already exhausted (OpenCode Go monthly 0% vs weekly).
      if (e.percentRemaining <= 0) continue;
      if (!e.resetAt) continue;
      const dur = windowDurationHours(e);
      // Exclude short/rolling windows (< 24h) from rollover alerts
      if (dur < 24) continue;
      if (dur > bestHours) {
        best = e;
        bestHours = dur;
      }
    }
    if (best) {
      const blocked = r.entries
        .filter(e => e && e.limited === true && e.resetAt)
        .map(e => ({ name: String(e.name || "").replace(/\s*\(limited\)$/i, ""), resetAt: e.resetAt }));
      out.push({ id, label: PROVIDER_LABELS[id] || r.label || id, entry: best, blocked });
    }
  }
  return out;
}

function isAntigravityShortBucket(id, entry) {
  if (id !== "google-antigravity" || !entry) return false;
  if (/claude|gpt|3p/i.test(`${entry.name || ""} ${entry.window || ""}`)) return false;
  return windowDurationHours(entry) < 24;
}

function canonicalWindowId(id, entry) {
  if (isAntigravityShortBucket(id, entry)) return "agy-gemini-5h";
  return String(entry?.window || entry?.name || "unspecified");
}

function displayEntryName(id, entry) {
  if (isAntigravityShortBucket(id, entry)) return "Gemini 5h";
  return String(entry?.name || entry?.window || "");
}

function isLondonQuietHours(nowMs = Date.now()) {
  try {
    const hourStr = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      hour: "2-digit",
      hour12: false,
    }).format(new Date(nowMs));
    const h = Number(hourStr) % 24;
    return h >= 23 || h < 7;
  } catch {
    return false;
  }
}

function parseTimestampMs(val) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim()) {
    const t = Date.parse(val.trim());
    return Number.isFinite(t) ? t : 0;
  }
  return 0;
}

function formatLondonTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleString("en-GB", {
      timeZone: "Europe/London",
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return String(iso);
  }
}

function bestHeadroomLines(providers, excludeId) {
  const candidates = [];
  for (const [id, r] of Object.entries(providers || {})) {
    if (id === excludeId || !r || !Array.isArray(r.entries)) continue;
    if (r.status && r.status !== "ok") continue;
    if (r.entries.some(e => e && e.limited === true && (e.percentRemaining ?? 0) <= 0)) continue;
    let pick = null;
    for (const e of r.entries) {
      if (!e || e.renderType !== "percent" || typeof e.percentRemaining !== "number") continue;
      if (e.limited === true || e.percentRemaining <= 0) continue;
      const dur = windowDurationHours(e);
      if (!pick) {
        pick = { e, dur };
      } else {
        const pickDurable = pick.dur >= 24;
        const curDurable = dur >= 24;
        if (curDurable && !pickDurable && e.percentRemaining >= 30) pick = { e, dur };
        else if (curDurable === pickDurable && e.percentRemaining > pick.e.percentRemaining) pick = { e, dur };
      }
    }
    if (pick) {
      candidates.push({
        label: PROVIDER_LABELS[id] || r.label || id,
        name: displayEntryName(id, pick.e),
        pct: Math.round(pick.e.percentRemaining),
        durable: pick.dur >= 24,
      });
    }
  }
  candidates.sort((a, b) => (b.pct - a.pct) || (Number(b.durable) - Number(a.durable)));
  if (!candidates.length) return "";
  const top = candidates.slice(0, 2).map(c => `${esc(c.label)} · ${esc(c.name)} (<b>${c.pct}%</b>)`);
  return `\n💡 Best headroom now: ${top.join(", ")}`;
}

function dashboardUrlButton() {
  return /^https?:\/\//i.test(String(DASHBOARD_URL || ""))
    ? { text: "🔗 Dashboard", url: DASHBOARD_URL }
    : null;
}

function buildAlertKeyboard(id, winId, isShort, pct) {
  const row1 = [{ text: "📊 Board", callback_data: "aiud:board" }];
  if (pct <= 0) {
    row1.push({ text: "🔔 Ping on reset", callback_data: `aiud:ping:${id}:${winId}`.slice(0, 64) });
  }
  const row2 = [];
  if (isShort) {
    row2.push({ text: "🔇 Mute 5h 24h", callback_data: "aiud:mute5h:24h" });
  }
  const urlBtn = dashboardUrlButton();
  if (urlBtn) row2.push(urlBtn);
  const rows = [row1];
  if (row2.length) rows.push(row2);
  return { inline_keyboard: rows };
}

function buildRolloverKeyboard() {
  const row = [{ text: "📊 Board", callback_data: "aiud:board" }];
  const urlBtn = dashboardUrlButton();
  if (urlBtn) row.push(urlBtn);
  return { inline_keyboard: [row] };
}

function authAlertHost() {
  return typeof COLLECTOR_NAME === "string" && COLLECTOR_NAME && COLLECTOR_NAME !== "collector"
    ? COLLECTOR_NAME
    : "the host";
}

function buildAuthAlertKeyboard() {
  const row1 = [
    { text: "🔄 Refresh", callback_data: "aiud:refresh" },
    { text: "📊 Board", callback_data: "aiud:board" },
  ];
  const urlBtn = dashboardUrlButton();
  return { inline_keyboard: urlBtn ? [row1, [urlBtn]] : [row1] };
}

function buildAuthAlertText(id, label, errMsg) {
  const host = esc(authAlertHost());
  const headline = `<b>🔑 ${esc(label)} — authentication expired</b>`;
  let body;
  switch (id) {
    case "anthropic":
      body =
        "Claude logins expire every ~30 days and cannot auto-renew.\n\n" +
        "<b>What to do:</b>\n" +
        `1. SSH in: <code>ssh ${host}</code>\n` +
        "2. Run: <code>claude auth login</code>\n" +
        "3. Open the printed link in any browser, sign in, and paste the code back (no SSH tunnel needed).\n" +
        "4. Tap 🔄 Refresh below or wait ≤10 min.";
      break;
    case "openai":
      body =
        "The ChatGPT OAuth refresh token expired or was revoked.\n\n" +
        "<b>What to do:</b>\n" +
        `1. SSH in: <code>ssh ${host}</code> and run <code>opencode auth login -p openai</code>\n` +
        `2. From your PC, tunnel the printed port: <code>ssh -L &lt;port&gt;:localhost:&lt;port&gt; ${host} -N</code>\n` +
        "3. Open the printed URL in your browser to finish login, then tap 🔄 Refresh.";
      break;
    case "google-antigravity":
      body =
        "The Antigravity OAuth session expired.\n\n" +
        "<b>What to do:</b>\n" +
        `1. SSH in: <code>ssh ${host}</code> and run <code>opencode auth login</code> → choose Google (Antigravity)\n` +
        `2. From your PC, tunnel the printed port: <code>ssh -L &lt;port&gt;:localhost:&lt;port&gt; ${host} -N</code>\n` +
        "3. Open the printed URL in your browser to finish login, then tap 🔄 Refresh.";
      break;
    case "opencode-go":
      body =
        "The OpenCode Go API key expired.\n\n" +
        "<b>What to do:</b>\n" +
        "1. Create a new API key in OpenCode Console.\n" +
        `2. Paste it in Dashboard → Settings (or run <code>opencode auth login -p opencode-go</code> on <code>${host}</code>), then tap 🔄 Refresh.`;
      break;
    case "alibaba-coding-plan":
      body =
        "The Alibaba Bailian credentials failed.\n\n" +
        "<b>What to do:</b>\n" +
        "1. Check or rotate the main-account AccessKey in Alibaba Cloud RAM.\n" +
        `2. SSH into <code>${host}</code> and run <code>bash /home/dave/stacks/ai-usage-dashboard/collector/qwen-openapi-setup.sh</code>.`;
      break;
    case "zai":
      body =
        "The Z.ai API key was rejected.\n\n" +
        "<b>What to do:</b>\n" +
        "1. Generate a fresh API key in Z.ai.\n" +
        `2. Update <code>zai-coding-plan</code> in <code>~/.local/share/opencode/auth.json</code> on <code>${host}</code>, then tap 🔄 Refresh.`;
      break;
    default:
      body = `Refresh session credentials on <code>${host}</code> to resume collection, then tap 🔄 Refresh.`;
      break;
  }
  const detail = `\n\n<i>Detail:</i> <code>${esc(String(errMsg || "").slice(0, 180))}</code>`;
  return `${headline}\n${body}${detail}`;
}

function buildStages(threshold) {
  const final = Math.max(5, Math.min(Number(threshold) || 15, 49));
  return [
    { pct: final, emoji: "🔴", headline: "nearly out", line: "Nearly out" },
    { pct: 0, emoji: "🚨", headline: "is out of allowance", line: "Nothing left" },
  ].sort((a, b) => b.pct - a.pct);
}

function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function buildAlertText(stage, info) {
  const { label, entry, pct, id, providers } = info;
  const entryName = displayEntryName(id, entry);
  const out = pct <= 0;
  const emoji = out ? "🚨" : stage.emoji;
  const headline = out ? "is out of allowance" : stage.headline;
  const pctText = out ? "Nothing left" : `<b>${pct}%</b> left`;
  const resetText = entry.resetAt ? "\nResets " + esc(formatLondonTime(entry.resetAt)) : "";
  const headroom = out && providers ? bestHeadroomLines(providers, id) : "";
  return `<b>${emoji} ${esc(label)} · ${esc(entryName)} — ${headline}</b>\n${pctText}${resetText}${headroom}`;
}

function buildRolloverAlertText(stageHours, info) {
  const { label, entry, pct, blocked, id } = info;
  const entryName = displayEntryName(id, entry);
  const emoji = "⏳";
  const headline = `resets in ~${stageHours} hours`;
  const pctText = `<b>${pct}%</b> allowance remaining before reset`;
  const resetText = entry.resetAt ? "\nResets " + esc(formatLondonTime(entry.resetAt)) : "";
  const blockedText = (blocked || []).length
    ? "\n" + blocked.map(b => {
        const when = b.resetAt ? formatLondonTime(b.resetAt) : "";
        return `⚠️ ${esc(b.name)} cap reached${when ? " until " + esc(when) : ""}`;
      }).join("\n")
    : "";
  return `<b>${emoji} ${esc(label)} · ${esc(entryName)} — ${headline}</b>\n${pctText}${resetText}${blockedText}`;
}

async function sendTelegram(cfg, text, replyMarkup = null) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), REQ_TIMEOUT_MS);
  const payload = {
    chat_id: cfg.chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  try {
    const res = await fetch(`${TG_API}/bot${cfg.token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const body = await res.json().catch(() => null);
    return { ok: res.ok && body?.ok === true, status: res.status };
  } catch (e) {
    return { ok: false, status: "transport-error" };
  } finally {
    clearTimeout(t);
  }
}

async function sendWebhook(url, payload) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), REQ_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    await res.arrayBuffer();
    return { ok: res.ok, status: res.status };
  } catch (e) {
    return { ok: false, status: "transport-error" };
  } finally {
    clearTimeout(t);
  }
}

async function runRolloverAlerts(providers, state, cfg, now = Date.now(), botState = {}) {
  if (!cfg.enabled || (!cfg.token && !cfg.webhookUrl) || cfg.rolloverEnabled === false) return;
  const quietUntil = parseTimestampMs(botState?.quietUntil);
  if (quietUntil > now || isLondonQuietHours(now)) return;
  const norm = (s) => (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s) ? s : s + "Z");
  const winKeyOf = (e) => `${e.window || ""}|${e.resetAt || ""}`;

  for (const { id, label, entry, blocked } of longestPeriodEntries(providers)) {
    const pct = entry.percentRemaining;
    if (pct < 15) continue;

    const resetMs = new Date(norm(entry.resetAt)).getTime();
    if (!Number.isFinite(resetMs) || isNaN(resetMs)) continue;
    // If an outer blocked cap resets at or after this window, the allowance is unspendable.
    if ((blocked || []).some(b => {
      const bMs = b?.resetAt ? new Date(norm(b.resetAt)).getTime() : NaN;
      return Number.isFinite(bMs) && bMs >= resetMs;
    })) {
      continue;
    }

    const hoursUntilReset = (resetMs - now) / (3600 * 1000);
    if (!(hoursUntilReset > 0 && hoursUntilReset <= 24)) continue;
    const stage = 24;

    const winKey = winKeyOf(entry);
    const prev = state.rolloverAlerts?.[id];
    let sent = {};
    if (prev && prev.winKey) {
      const pk = prev.winKey.split("|");
      const ck = winKey.split("|");
      const sameReset = (!pk[1] && !ck[1]) || (pk[1] && ck[1] &&
        Math.abs(new Date(norm(pk[1])).getTime() - new Date(norm(ck[1])).getTime()) < 2 * 3600 * 1000);
      if (pk[0] === ck[0] && sameReset) {
        sent = (prev.stages && typeof prev.stages === "object") ? prev.stages : {};
      }
    }

    const delivered = channel => Boolean(sent[24]?.[channel] || sent[12]?.[channel]);

    const saveReceipt = channel => {
      const current = sent[stage];
      sent[stage] = { ...(current && typeof current === "object" ? current : {}), [channel]: new Date().toISOString() };
      state.rolloverAlerts = state.rolloverAlerts || {};
      state.rolloverAlerts[id] = { winKey, stages: sent };
      writeState(state);
    };

    if (cfg.token && cfg.chatId && !delivered("telegram")) {
      const result = await sendTelegram(
        cfg,
        buildRolloverAlertText(stage, { id, label, entry, pct, blocked }),
        buildRolloverKeyboard()
      );
      if (result.ok) saveReceipt("telegram");
      else console.log(JSON.stringify({ alerts: "delivery-failed", provider: id, channel: "telegram", alertType: "rollover", status: result.status }));
    }
    if (cfg.webhookUrl && !delivered("webhook")) {
      const result = await sendWebhook(cfg.webhookUrl, {
        event: "rollover_alert",
        provider: id,
        label,
        entry: { name: entry.name, window: entry.window, percentRemaining: pct, resetAt: entry.resetAt },
        blocked: (blocked || []).map(b => ({ name: b.name, resetAt: b.resetAt })),
        hoursBeforeReset: stage,
        dashboardUrl: DASHBOARD_URL,
        timestamp: new Date().toISOString(),
      });
      if (result.ok) saveReceipt("webhook");
      else console.log(JSON.stringify({ alerts: "delivery-failed", provider: id, channel: "webhook", alertType: "rollover", status: result.status }));
    }
  }
}

async function runResetNotifications(providers, state, cfg, now = Date.now(), botState = {}) {
  const norm = (s) => (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s) ? s : s + "Z");
  const exhausted = (state.exhausted && typeof state.exhausted === "object") ? state.exhausted : {};
  const pingMap = (botState?.pingOnReset && typeof botState.pingOnReset === "object") ? botState.pingOnReset : {};
  const quietUntil = parseTimestampMs(botState?.quietUntil);

  for (const [id, r] of Object.entries(providers || {})) {
    if (!r || !Array.isArray(r.entries)) continue;
    const label = PROVIDER_LABELS[id] || r.label || id;
    const seenWinIds = new Set();
    for (const e of r.entries) {
      if (!e || e.renderType !== "percent" || typeof e.percentRemaining !== "number") continue;
      if (id === "google-antigravity" && /claude|gpt|3p/i.test(`${e.name || ""} ${e.window || ""}`)) continue;
      const winId = canonicalWindowId(id, e);
      if (seenWinIds.has(winId)) continue;
      seenWinIds.add(winId);
      const winKey = `${winId}|${e.resetAt || ""}`;
      if (e.percentRemaining <= 0) {
        if (exhausted[id]?.[winId] !== winKey) {
          state.exhausted = state.exhausted || {};
          state.exhausted[id] = state.exhausted[id] || {};
          state.exhausted[id][winId] = winKey;
          writeState(state);
        }
        continue;
      }
      const prevExhausted = exhausted[id]?.[winId];
      if (!prevExhausted) continue;
      const prevReset = prevExhausted.split("|")[1] || "";
      const prevResetMs = prevReset ? new Date(norm(prevReset)).getTime() : NaN;
      const curResetMs = e.resetAt ? new Date(norm(e.resetAt)).getTime() : NaN;
      const hasNewReset = Boolean(e.resetAt) && (
        !Number.isFinite(prevResetMs) ||
        (Number.isFinite(curResetMs) && Math.abs(curResetMs - prevResetMs) >= 2 * 3600 * 1000)
      );
      if (!hasNewReset) continue;

      const isDurable = windowDurationHours(e) >= 24;
      const pingKey = `${id}:${winId}`;
      const pingRequested = Boolean(pingMap[pingKey] || pingMap[id]);
      if (!isDurable && !pingRequested) {
        delete state.exhausted[id][winId];
        writeState(state);
        continue;
      }
      if (state.resetNotified?.[id]?.[winId] === winKey) {
        delete state.exhausted[id][winId];
        writeState(state);
        continue;
      }
      if (!pingRequested && (quietUntil > now || isLondonQuietHours(now))) {
        continue;
      }
      if (cfg.token && cfg.chatId) {
        const entryName = displayEntryName(id, e);
        const pctInt = Math.round(e.percentRemaining);
        const resetLine = e.resetAt ? `\nNext reset ${esc(formatLondonTime(e.resetAt))}` : "";
        const text = `<b>✅ ${esc(label)} · ${esc(entryName)} — back online</b>\n<b>${pctInt}%</b> available${resetLine}`;
        const result = await sendTelegram(cfg, text, buildRolloverKeyboard());
        if (result.ok) {
          state.resetNotified = state.resetNotified || {};
          state.resetNotified[id] = state.resetNotified[id] || {};
          state.resetNotified[id][winId] = winKey;
          delete state.exhausted[id][winId];
          writeState(state);
        } else {
          console.log(JSON.stringify({ alerts: "delivery-failed", provider: id, channel: "telegram", alertType: "reset", status: result.status }));
        }
      }
    }
  }
}

async function runAuthAlerts(providers, state, cfg, now = Date.now(), skipped = {}) {
  const authRe = /\b(auth(?:entication)?|cookie|401|403|unauthorized|forbidden|expired|login|re-?login|reauth|token\s+invalid)\b/i;
  const transientRe = /429|rate-limited|too-soon/i;
  const ids = new Set([...Object.keys(providers || {}), ...Object.keys(skipped || {})]);
  for (const id of ids) {
    const r = providers?.[id];
    if (r && r.status !== "error") {
      if (state.authAlerts?.[id]) {
        delete state.authAlerts[id];
        writeState(state);
      }
      continue;
    }
    const errMsg = r?.status === "error" ? String(r.error || "") : String(skipped?.[id] || "");
    if (!errMsg || !authRe.test(errMsg) || transientRe.test(errMsg)) continue;
    if (state.authAlerts?.[id]?.sentAt) continue;
    const label = PROVIDER_LABELS[id] || r?.label || id;
    if (cfg.token && cfg.chatId) {
      const result = await sendTelegram(cfg, buildAuthAlertText(id, label, errMsg), buildAuthAlertKeyboard());
      if (result.ok) {
        state.authAlerts = state.authAlerts || {};
        state.authAlerts[id] = { sentAt: new Date(now).toISOString(), error: errMsg.slice(0, 120) };
        writeState(state);
      } else {
        console.log(JSON.stringify({ alerts: "delivery-failed", provider: id, channel: "telegram", alertType: "auth", status: result.status }));
      }
    }
  }
}

async function runAlerts(providers, state, cfg, now = Date.now(), botState = {}, skipped = {}) {
  if (!cfg.enabled || (!cfg.token && !cfg.webhookUrl)) {
    console.log(JSON.stringify({ at: new Date().toISOString(), alerts: "disabled" }));
    return;
  }
  const stages = buildStages(cfg.threshold);
  const norm = (s) => (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s) ? s : s + "Z");
  const mute5hUntil = parseTimestampMs(botState?.mute5hUntil);
  const quietUntil = parseTimestampMs(botState?.quietUntil);

  for (const { id, label, entry } of tightestEntry(providers)) {
    const pct = entry.percentRemaining;
    const isShort = windowDurationHours(entry) < 24;
    if (isShort && mute5hUntil > now) continue;
    if (quietUntil > now && pct > 0) continue;
    const stage = [...stages].reverse().find(s => pct <= s.pct);
    if (!stage) continue;
    if (isShort && stage.pct > 0) continue;

    const windowId = canonicalWindowId(id, entry);
    const winKey = `${windowId}|${entry.resetAt || ""}`;
    state.alerts = state.alerts || {};
    const legacy = state.alerts[id];
    if (legacy?.winKey) {
      const rawLegacyWinId = legacy.winKey.split("|")[0] || windowId;
      const legacyWindowId = id === "google-antigravity" && /^agy-(g3flash|g3pro|g3image|g4neon|g4hydrogen)$/i.test(rawLegacyWinId)
        ? "agy-gemini-5h"
        : rawLegacyWinId;
      state.alertWindows = state.alertWindows || {};
      state.alertWindows[id] = state.alertWindows[id] || {};
      if (!state.alertWindows[id][legacyWindowId]) {
        state.alertWindows[id][legacyWindowId] = legacy;
        writeState(state); // Preserve old window before another overwrites it.
      }
    }
    // Keep each window's receipts when another window becomes the tightest.
    // Fall back to the legacy last-window record during migration.
    const prev = state.alertWindows?.[id]?.[windowId] || state.alerts[id];
    let sent = {};
    if (prev && prev.winKey) {
      const pk = prev.winKey.split("|");
      const ck = winKey.split("|");
      const sameReset = (!pk[1] && !ck[1]) || (pk[1] && ck[1] &&
        Math.abs(new Date(norm(pk[1])).getTime() - new Date(norm(ck[1])).getTime()) < 2 * 3600 * 1000);
      if ((pk[0] === ck[0] || isAntigravityShortBucket(id, entry)) && sameReset) {
        sent = (prev.stages && typeof prev.stages === "object") ? prev.stages : {};
        if (!prev.stages && pct <= ALERT_THRESHOLD_DEFAULT) sent[stage.pct] = true;
      }
    }
    // Legacy strings are retained as sent, without replaying uncertain history.
    // New receipts are per destination so one success cannot mask another failure.
    const delivered = channel => Object.entries(sent).some(([level, receipt]) =>
      Number(level) <= stage.pct && (typeof receipt === "string" || receipt === true || receipt?.[channel]));
    const saveReceipt = channel => {
      const receipt = sent[stage.pct];
      sent[stage.pct] = { ...(receipt && typeof receipt === "object" ? receipt : {}), [channel]: new Date().toISOString() };
      state.alerts[id] = { winKey, stages: sent };
      state.alertWindows = state.alertWindows || {};
      state.alertWindows[id] = state.alertWindows[id] || {};
      state.alertWindows[id][windowId] = { winKey, stages: sent };
      writeState(state);
    };
    if (cfg.token && cfg.chatId && !delivered("telegram")) {
      const result = await sendTelegram(
        cfg,
        buildAlertText(stage, { id, label, entry, pct, providers }),
        buildAlertKeyboard(id, windowId, isShort, pct)
      );
      if (result.ok) saveReceipt("telegram");
      else console.log(JSON.stringify({ alerts: "delivery-failed", provider: id, channel: "telegram", status: result.status }));
    }
    if (cfg.webhookUrl && !delivered("webhook")) {
      const result = await sendWebhook(cfg.webhookUrl, {
        event: "allowance_alert",
        provider: id,
        label,
        entry: { name: displayEntryName(id, entry), window: windowId, percentRemaining: pct, resetAt: entry.resetAt },
        stage: stage.pct,
        threshold: cfg.threshold,
        dashboardUrl: DASHBOARD_URL,
        timestamp: new Date().toISOString(),
      });
      if (result.ok) saveReceipt("webhook");
      else console.log(JSON.stringify({ alerts: "delivery-failed", provider: id, channel: "webhook", status: result.status }));
    }
  }
  await runResetNotifications(providers, state, cfg, now, botState);
  await runAuthAlerts(providers, state, cfg, now, skipped);
  await runRolloverAlerts(providers, state, cfg, now, botState);
}

async function main() {
  const auth = readAuth();
  const state = readState();
  const dashSettings = readDashboardSettings();
  const ocGo = resolveAndSyncOpenCodeGoKey({
    auth,
    authPath: AUTH_FILE,
    settings: dashSettings,
    env: envValue(readParentEnv(), "AIUD_OPENCODE_GO_API_KEY"),
    state,
    writeState,
  });
  if (ocGo.syncError) {
    console.log(JSON.stringify({ at: new Date().toISOString(), warn: "opencode-go auth.json sync failed: " + ocGo.syncError }));
  }
  const providers = {};
  const skipped = {};
  // Set when the Claude token refresher did anything but confirm a fresh
  // token; carried into the collect log so a dead login is visible as itself
  // instead of "no usable entries in CLI output" (2026-11-02 incident).
  let claudeAuth = "";
  const radeonLoad = fetchRadeonLoad();
  const direct = { zai: await fetchZai(auth), "opencode-go": await fetchOpenCodeGo(ocGo.key), "radeon-cloud": await radeonLoad };
  const aliCookie = (typeof dashSettings.alibabaCookie === "string" && dashSettings.alibabaCookie) ||
    envValue(readParentEnv(), "AIUD_ALIBABA_COOKIE").replace(/^["']|["']$/g, "");
  const qwenKey = resolveQwenApiKey({
    auth,
    settings: dashSettings,
    env: envValue(readParentEnv(), "AIUD_QWEN_API_KEY"),
  });
  {
    // Qwen source order: (1) bailian-cli token-plan usage — main-account
    // AccessKey, self-refreshing console token, so this is the permanent
    // source (see DECISIONS.md); (2) live logged-in Chromium profile inside
    // the qwen-browser container, grabbed over CDP and verified against the
    // real usage API — verified grabs also write back into settings.json so
    // keepalive stays consistent; (3) the settings/env cookie as before;
    // (4) token-plan API key fallback (coarse available/exhausted).
    let qwenResult = await fetchQwenCli();
    if (qwenResult.status !== "ok") {
      let qwenCookie = aliCookie || "";
      {
        const grabbed = await grabAliCookieFromBrowser();
        if (grabbed.ok) {
          const ver = await verifyAliCookie(grabbed.cookie);
          if (ver.ok) {
            qwenCookie = grabbed.cookie;
            const dash = readDashboardSettings();
            if ((dash.alibabaCookie || "") !== grabbed.cookie) {
              dash.alibabaCookie = grabbed.cookie;
              try {
                writeSettingsAtomic(join(DATA_DIR, "settings.json"), dash);
              } catch {}
            }
          }
        }
      }
      // Qwen has two complementary sources: the console session (real
      // percentage windows) and the token-plan API key (always answers:
      // available / exhausted+reset). Cookie first for fidelity; key takes
      // over silently when it is dead/absent.
      const cookieResult = qwenCookie ? await fetchQwen(qwenCookie) : { status: "unavailable" };
      if (cookieResult.status !== "unavailable") qwenResult = cookieResult;
      if (qwenResult.status !== "ok" && qwenKey) {
        const keyResult = await fetchQwenTokenPlan(qwenKey);
        if (keyResult.status === "ok" || !qwenCookie || keyResult.status !== "unavailable") {
          qwenResult = keyResult;
        }
      }
    }
    direct["alibaba-coding-plan"] = qwenResult;
  }
  for (const [id, r] of Object.entries(direct)) {
    if (r.status !== "unavailable") providers[id] = r;
  }
  for (const id of STATUS_PROVIDERS) {
    if (providers[id]) continue;
    if (id === "anthropic") {
      const refresh = await refreshClaudeTokenIfNeeded();
      if (refresh.reason !== "fresh") {
        claudeAuth = refresh.ok
          ? refresh.reason
          : `${refresh.reason}${refresh.detail ? ": " + refresh.detail : ""}`;
      }
      if (state.anthropic429Until > Date.now()) {
        const mins = Math.ceil((state.anthropic429Until - Date.now()) / 60000);
        providers.anthropic = { status: "error", error: `Anthropic quota probe paused after HTTP 429; retry in ~${mins}m.` };
        continue;
      }
      const directAnth = await fetchAnthropicDirect(auth);
      if (directAnth.status === "ok") {
        providers.anthropic = directAnth;
        if (state.anthropic429Until) {
          delete state.anthropic429Until;
          writeState(state);
        }
        continue;
      }
      if (directAnth.status === "error" && /429/.test(directAnth.error)) {
        providers.anthropic = directAnth;
        state.anthropic429Until = Date.now() + ANTHROPIC_429_COOLDOWN_MS;
        writeState(state);
        continue;
      }
    }
    if (id === "openai") {
      // opencode-quota reads auth.json directly and never triggers a refresh;
      // renew the ChatGPT token ourselves before probing.
      await refreshOpenAITokenIfNeeded();
    }
    const cli = runStatusCli(id);
    if (cli.error) {
      skipped[id] = String(cli.error).slice(0, 160);
      continue;
    }
    const sections = parseStatus(cli.text);
    const sec = sections[id] || sections[id.replace(/-/g, "_")];
    if (!sec) {
      skipped[id] = "no status section in CLI output";
      continue;
    }
    const r = fetchFromStatus(id, sec);
    if (r.status === "unavailable") {
      skipped[id] = id === "anthropic" && claudeAuth
        ? `Claude login needs attention (${claudeAuth})`
        : "no usable entries in CLI output";
      continue;
    }
    if (id === "google-antigravity") {
      r.entries = renameAntigravityDisplayEntries(filterAntigravityDisplayEntries(r.entries));
      const plan = await probeGooglePlan();
      const summaryRows = [...(plan?.weekly || []), ...(plan?.fiveHour || [])];
      // The quota summary is what the Antigravity app's View Usage panel shows.
      // Its Claude/GPT group buckets replace the CLI's per-model Claude row:
      // that row's quotaInfo is not a live allowance. It read a near-constant
      // 49-50% with a weekly-looking reset while the summary and the app both
      // showed 100% weekly / 100% 5h (history.jsonl 18-24 Nov; panel checked
      // 2026-11-24). The per-model row stays only as a fallback for a run in
      // which the summary did not answer.
      let claudeFromSummary = false;
      if (summaryRows.some(e => /^agy-3p-/.test(String(e?.window || "")))) {
        const before = r.entries.length;
        r.entries = r.entries.filter(e => e.window !== "agy-claude");
        claudeFromSummary = r.entries.length !== before;
      }
      // Gemini 4 Neon, Hydrogen and Carbon are offerings the pinned CLI's
      // catalogue UA cannot see. All share the Gemini 5h bucket, so publish
      // their own quotaInfo entries beside the other Gemini rows.
      const addedCatalogue = [];
      for (const [entry, label] of [[plan?.neon, "Gemini Neon"], [plan?.hydrogen, "Gemini Hydrogen"], [plan?.carbon, "Gemini Carbon"]]) {
        if (entry && !r.entries.some(e => e.window === entry.window)) {
          r.entries.push(entry);
          addedCatalogue.push(label);
        }
      }
      if (addedCatalogue.length) {
        r.note = [r.note, `${joinLabels(addedCatalogue)} from Google's model catalogue`].filter(Boolean).join(" · ");
      }
      if (!r.entries.some(e => /g4\s*argon/i.test(String(e.name || "")))) {
        if (plan?.argon) {
          r.entries.push(plan.argon);
          const source = plan.argonSource === "catalogue" ? "model catalogue" : "quota summary";
          r.note = [r.note, `G4Argon from Google's ${source}`].filter(Boolean).join(" · ");
        } else {
          const unavailable = antigravityG4ArgonUnavailable(plan);
          r.entries.push(unavailable.entry);
          r.note = [r.note, unavailable.note].filter(Boolean).join(" · ");
        }
      }
      // Keep the constant-full annotation tied to the per-model + Argon shape
      // it was written for; the durable weekly rows have their own resets and
      // would otherwise hide the unmetered-account note.
      const constantFull = isConstantAntigravityReport(r.entries);
      // The summary's plan-level buckets: Gemini weekly, and the Claude/GPT
      // weekly + 5h limits. Per-model rows only show the 5h Gemini bucket, so
      // without these the durable allowance can read 100% while mostly used.
      const addedSummary = [];
      for (const entry of summaryRows) {
        if (r.entries.some(e => e.window === entry.window)) continue;
        r.entries.push(entry);
        addedSummary.push(String(entry.window || ""));
      }
      if (claudeFromSummary) {
        r.note = [r.note, "Claude/GPT limits from Google's quota summary"].filter(Boolean).join(" · ");
      }
      if (addedSummary.some(w => /weekly/.test(w))) {
        r.note = [r.note, "weekly allowances from Google's quota summary"].filter(Boolean).join(" · ");
      }
      if (constantFull) {
        r.note = [r.note, "Google AI Pro · live quota"].filter(Boolean).join(" · ");
      }
    }
    providers[id] = r;
    if (id === "anthropic" && r.status === "error" && /429/.test(r.error)) {
      state.anthropic429Until = Date.now() + ANTHROPIC_429_COOLDOWN_MS;
      writeState(state);
    } else if (id === "anthropic" && r.status === "ok" && state.anthropic429Until) {
      delete state.anthropic429Until;
      writeState(state);
    }
  }
  const envelope = {
    version: 2,
    exportedAt: Math.floor(Date.now() / 1000),
    collector: COLLECTOR_NAME,
    providers,
  };
  await runAlerts(providers, state, readAlertConfig(), Date.now(), readBotState(), skipped);
  const key = readIngestKey();
  const res = await fetch(INGEST_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Ingest-Key": key },
    body: JSON.stringify(envelope),
  });
  const line = {
    at: new Date().toISOString(),
    http: res.status,
    providers: Object.fromEntries(Object.entries(providers).map(([id, r]) => [id, r.status])),
  };
  if (Object.keys(skipped).length) line.skipped = skipped;
  if (claudeAuth) line.claudeAuth = claudeAuth;
  console.log(JSON.stringify(line));
  process.exit(res.status === 204 ? 0 : 1);
}

main().catch(e => {
  console.log(JSON.stringify({ at: new Date().toISOString(), fatal: String(e.message || e) }));
  process.exit(1);
});

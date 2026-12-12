// Pure parsing helpers for provider quota payloads. Kept out of collect.mjs so
// they can be unit-tested without the collector's network and state dependencies.

export const ZAI_WINDOW_NAMES = { fiveHour: "Last 5 hours", weekly: "This week", mcp: "Tools (MCP)" };

// Provider reset timestamps arrive as epoch milliseconds (Z.ai) or ISO strings
// (OpenCode Go). A malformed value must not throw while the collector is
// assembling every provider; drop the reset instead.
export function isoFrom(value) {
  if (value == null || value === "") return undefined;
  const text = String(value);
  const ms = typeof value === "number"
    ? value
    : /^\d{10,}$/.test(text) ? Number(text) : Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

// Z.ai keys every allowance row by `unit` and has renamed the `type` string more
// than once (TOKENS_LIMIT on the token plans, CREDIT_LIMIT on the credit plans —
// verified live 2026-09-21, when the card died with "no usable windows" because
// the parser matched the old type literally). Mapping on unit keeps the card
// alive through plan renames: 3 = the rolling 5-hour window, 6 = the weekly
// window. TIME_LIMIT is the MCP tool allowance and carries no unit.
const ZAI_UNIT_WINDOWS = { 3: "fiveHour", 6: "weekly" };

export function zaiLimitWindow(limit) {
  const type = String(limit?.type || "");
  if (!type.endsWith("_LIMIT")) return null;
  if (type === "TIME_LIMIT") return "mcp";
  return ZAI_UNIT_WINDOWS[Number(limit?.unit)] || null;
}

// Z.ai's quota endpoint publishes usage windows only; the plan's billing date
// lives on the console subscription endpoint and answers to the same coding
// key. One row per purchased subscription — only a VALID row with a renewal
// date is usable. Keep the date as YYYY-MM-DD text: the console returns local
// dates, and parsing them into a Date would shift the day across timezones.
export function parseZaiSubscription(body) {
  const rows = Array.isArray(body?.data) ? body.data : [];
  const active = rows.find(row => {
    if (!row || String(row.status || "").toUpperCase() !== "VALID") return false;
    return /^\d{4}-\d{2}-\d{2}/.test(String(row.nextRenewTime || ""));
  });
  if (!active) return null;
  const productName = typeof active.productName === "string" ? active.productName.trim() : "";
  const billingCycle = typeof active.billingCycle === "string" ? active.billingCycle.trim().toLowerCase() : "";
  return {
    productName: productName || null,
    nextRenewDate: String(active.nextRenewTime).slice(0, 10),
    billingCycle: billingCycle || null,
    autoRenew: active.autoRenew === true || Number(active.autoRenew) === 1,
  };
}

// Percentage of the window still AVAILABLE. The API's `percentage` field is the
// share USED, floored to a whole percent; when a row carries its raw numbers
// those are exact, so they win (Z.ai "lite" weekly: 39 of 2000 used reads
// 98.05% remaining while `percentage` reports only "1" used).
export function zaiRemainingPercent(limit) {
  const cap = Number(limit?.usage);
  if (Number.isFinite(cap) && cap > 0) {
    const left = Number(limit?.remaining);
    if (Number.isFinite(left) && left >= 0) return clampPercent((left / cap) * 100);
    const used = Number(limit?.currentValue);
    if (Number.isFinite(used) && used >= 0) return clampPercent(((cap - used) / cap) * 100);
  }
  const usedPercent = Number(limit?.percentage);
  if (Number.isFinite(usedPercent)) return clampPercent(100 - usedPercent);
  return null;
}

// Google's quota buckets (`remainingFraction`, surfaced by the quota CLI as
// `percent_remaining`) are a constant 1 for accounts Google does not meter, and
// every model then shares one reset stamped "now + 5 h" (verified 2026-09-21:
// all 27 buckets at 1.0 on a free-tier Antigravity account, pinned at 100%
// across 500 consecutive samples). Such a report carries no information, so the
// collector must not publish it as an allowance. A report is treated as the
// placeholder only when it matches the whole signature: every window exactly
// 100%, one shared reset, and that reset inside the rolling 5-hour window. Real
// usage — or a real rate-limit event, which the CLI reports as 0% with the
// server's own reset time — never matches, so the card resumes normal reporting
// on its own once the account is metered.
export function isConstantAntigravityReport(entries, now = Date.now()) {
  const rows = (entries || []).filter(e => e && e.renderType === "percent" && typeof e.percentRemaining === "number");
  if (rows.length < 2) return false;
  if (!rows.every(e => e.percentRemaining === 100)) return false;
  if (!rows[0].resetAt) return false;
  if (new Set(rows.map(e => e.resetAt)).size !== 1) return false;
  const delta = Date.parse(rows[0].resetAt) - now;
  return delta > 4 * 60 * 60 * 1000 && delta < 6 * 60 * 60 * 1000;
}

function clampPercent(value) {
  // Two decimals is plenty for a percentage and keeps the published JSON free of
  // float dust like 98.00000000000001.
  return Math.max(0, Math.min(100, Math.round(value * 100) / 100));
}

function parseAnthropicWindow(win) {
  if (!win || typeof win !== "object") return null;
  const rawUsed = win.utilization ?? win.used_percentage ?? win.usedPercentage ?? win.used_percent ?? win.usedPercent;
  const used = typeof rawUsed === "string" ? Number(rawUsed) : rawUsed;
  if (typeof used !== "number" || !Number.isFinite(used)) return null;
  const rawReset = win.resets_at ?? win.resetsAt ?? win.reset_at ?? win.resetAt;
  let resetAt;
  if (typeof rawReset === "string" && rawReset.trim()) {
    const ms = Date.parse(rawReset.trim());
    if (Number.isFinite(ms)) resetAt = new Date(ms).toISOString();
  }
  return {
    limited: used >= 100,
    percentRemaining: Math.max(0, Math.min(100, Math.round(100 - used))),
    resetAt,
  };
}

export function parseAnthropicOAuthUsage(data) {
  if (!data || typeof data !== "object") return null;
  const roots = [data, data.quota, data.usage, data.rate_limits, data.rateLimits, data.oauth_usage, data.oauthUsage]
    .filter(r => r && typeof r === "object");
  for (const root of roots) {
    const five = parseAnthropicWindow(root.five_hour ?? root.fiveHour);
    const seven = parseAnthropicWindow(root.seven_day ?? root.sevenDay);
    if (!five || !seven) continue;
    const entries = [
      { name: "5h", renderType: "percent", percentRemaining: five.percentRemaining, resetAt: five.resetAt, window: "5h" },
      { name: "Weekly", renderType: "percent", percentRemaining: seven.percentRemaining, resetAt: seven.resetAt, window: "weekly" },
    ];
    // A full session is unusable when the account-wide weekly cap is reached.
    if (five.limited) entries[0].limited = true;
    if (seven.limited) entries[1].limited = true;
    const rows = Array.isArray(root.seven_day_breakdown?.rows) ? root.seven_day_breakdown.rows : [];
    const activeRows = rows
      .filter(r => r && typeof r.display_name === "string" && typeof r.percent === "number" && r.percent > 0)
      .map(r => `${r.display_name} ${Math.round(r.percent)}%`);
    const result = { status: "ok", label: "anthropic", entries };
    if (activeRows.length) result.note = "weekly usage: " + activeRows.join(" · ");
    return result;
  }
  return null;
}

// Keep the CLI fallback for unrecognised windows and plans with extra limits.
// model_usage reports availability, never an independent percentage.
export function parseCodexUsage(data, now = Date.now()) {
  const limits = data?.rate_limit;
  if (!limits || data.code_review_rate_limit?.primary_window || data.spend_control?.individual_limit) return null;
  const entries = [];
  for (const raw of [limits.primary_window, limits.secondary_window]) {
    if (!raw) continue;
    const window = { 18000: "5h", 604800: "weekly", 2628000: "monthly" }[raw.limit_window_seconds];
    if (!window || !Number.isFinite(raw.used_percent) || entries.some(e => e.window === window)) return null;
    const ms = raw.reset_at > 0 ? raw.reset_at * 1000 : raw.reset_after_seconds > 0 ? now + raw.reset_after_seconds * 1000 : NaN;
    const resetAt = Number.isFinite(new Date(ms).getTime()) ? new Date(ms).toISOString() : undefined;
    entries.push({
      name: { "5h": "5h", weekly: "Weekly", monthly: "Monthly" }[window],
      window, renderType: "percent", percentRemaining: Math.round(clampPercent(100 - raw.used_percent)), resetAt,
      ...(raw.used_percent >= 100 ? { limited: true } : {}),
    });
  }
  if (!entries.length) return null;
  if (typeof data.plan_type === "string" && /^[a-z0-9_-]{1,40}$/i.test(data.plan_type)) {
    entries.push({ name: "Plan", renderType: "value", value: data.plan_type });
  }
  for (const [name, model] of Object.entries(data.model_usage || {})) {
    if (typeof model?.available !== "boolean" || !/^[a-z0-9._-]{1,80}$/i.test(name)) continue;
    entries.push({ name, renderType: "value", value: model.available ? "Available" : "Unavailable" });
  }
  return { status: "ok", label: "openai", entries };
}

const ANTIGRAVITY_MODEL_SPECS = [
  {
    id: "G4ARGON",
    name: "G4Argon",
    window: "agy-g4argon",
    keys: [
      "gemini-4-argon",
      "gemini-4-argon-high",
      "gemini-4-argon-medium",
      "gemini-4-argon-low",
      "gemini-4-argon-contributor",
      "gemini-4-pro",
      "gemini-4-flash",
    ],
    prefixRe: /argon/i,
  },
  {
    id: "G3PRO",
    name: "G3Pro",
    window: "agy-g3pro",
    keys: [
      "gemini-3.1-pro",
      "gemini-3.1-pro-high",
      "gemini-3.1-pro-low",
      "gemini-3-pro-high",
      "gemini-3-pro-low",
      "gemini-3.5-pro-high",
      "gemini-3.5-pro-low",
    ],
    prefixRe: /^gemini-3(?:\.\d+)?-pro(?!-image)/i,
  },
  {
    id: "G3FLASH",
    name: "Gemini Flash",
    window: "agy-g3flash",
    keys: [
      "gemini-3.8-flash-high",
      "gemini-3.8-flash-medium",
      "gemini-3.8-flash-low",
      "gemini-3.8-flash-tiered",
      "gemini-3-flash",
      "gemini-3.6-flash-high",
      "gemini-3.6-flash-medium",
      "gemini-3.6-flash-low",
      "gemini-3.5-flash-low",
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
    ],
    prefixRe: /^gemini-3(?:\.\d+)?-flash(?!-image)/i,
  },
  {
    id: "CLAUDE",
    name: "Claude",
    window: "agy-claude",
    keys: [
      "claude-opus-5-5-high",
      "claude-opus-5-5-medium",
      "claude-opus-5-5-low",
      "claude-sonnet-5-5-high",
      "claude-sonnet-5-5-medium",
      "claude-sonnet-5-5-low",
      "claude-opus-4-6-thinking",
      "claude-opus-4-6",
      "claude-sonnet-4-6-thinking",
      "claude-sonnet-4-6",
      "claude-opus-4-5-thinking",
      "claude-opus-4-5",
    ],
    prefixRe: /^(?:gemini-)?claude-(?:opus|sonnet)-/i,
  },
  {
    id: "G3IMAGE",
    name: "Gemini Image",
    window: "agy-g3image",
    keys: [
      "gemini-3.1-flash-image",
      "gemini-3-pro-image",
    ],
    prefixRe: /^gemini-3(?:\.\d+)?-(?:pro|flash)-image/i,
  },
  {
    id: "G4HYDROGEN",
    name: "Gemini Hydrogen",
    window: "agy-g4hydrogen",
    keys: [
      "gemini-4-hydrogen-high",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-low",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-hydrogen",
    ],
    prefixRe: /^gemini-4-hydrogen/i,
  },
  {
    id: "G4NEON",
    name: "Gemini Neon",
    window: "agy-g4neon",
    keys: [
      "gemini-4-neon-high",
      "gemini-4-neon-medium",
      "gemini-4-neon-low",
      "gemini-4-neon-xhigh",
      "gemini-4-neon",
    ],
    prefixRe: /^gemini-4-neon/i,
  },
];

export function extractAntigravityModelEntries(modelsMap) {
  if (!modelsMap || typeof modelsMap !== "object") return [];
  const allKeys = Object.keys(modelsMap);
  const entries = [];
  for (const spec of ANTIGRAVITY_MODEL_SPECS) {
    let matched = null;
    for (const k of spec.keys) {
      if (modelsMap[k]?.quotaInfo) {
        matched = modelsMap[k].quotaInfo;
        break;
      }
    }
    if (!matched) {
      const fallbackKey = allKeys.find(k => spec.prefixRe.test(k) && modelsMap[k]?.quotaInfo);
      if (fallbackKey) matched = modelsMap[fallbackKey].quotaInfo;
    }
    if (!matched || typeof matched.remainingFraction !== "number") continue;
    entries.push({
      name: spec.name,
      renderType: "percent",
      percentRemaining: Math.max(0, Math.min(100, Math.round(matched.remainingFraction * 100))),
      resetAt: matched.resetTime || undefined,
      window: spec.window,
    });
  }
  return entries;
}

// Google renamed the per-model offerings again (2026-11-12): the catalogue's
// Flash/Image rows are no longer "G3Flash"/"G3Image", and Gemini 3 Pro is gone.
// Keep the stable window ids (history, alerts) and rename only the display
// label so the card names what Google currently offers.
const ANTIGRAVITY_DISPLAY_RENAMES = {
  G3Flash: "Gemini Flash",
  G3Image: "Gemini Image",
};

export function renameAntigravityDisplayEntries(entries) {
  return (entries || []).map(entry => {
    const name = ANTIGRAVITY_DISPLAY_RENAMES[entry?.name];
    return name ? { ...entry, name } : entry;
  });
}

function antigravityCatalogueModelEntry(modelsMap, keyRe, name, window) {
  if (!modelsMap || typeof modelsMap !== "object") return null;
  const key = Object.keys(modelsMap).find(k => keyRe.test(k) && modelsMap[k]?.quotaInfo);
  if (!key) return null;
  const quota = modelsMap[key].quotaInfo;
  if (typeof quota.remainingFraction !== "number" || !Number.isFinite(quota.remainingFraction)) return null;
  return {
    name,
    renderType: "percent",
    percentRemaining: Math.round(Math.max(0, Math.min(1, quota.remainingFraction)) * 100),
    resetAt: typeof quota.resetTime === "string" && quota.resetTime.trim() ? quota.resetTime.trim() : undefined,
    window,
  };
}

// Gemini 4 Hydrogen is a new offering (2026-11-12) listed only by the daily
// host's fetchAvailableModels catalogue and only under the newer AGY UA the
// pinned quota CLI does not send. It shares the Gemini 5h bucket with Flash
// (no separate allowance), so publish the model's own quotaInfo honestly and
// let the card show it beside the other Gemini rows. Gemini 4 Carbon is listed
// as *-disabled with no quotaInfo and must never become a row.
export function antigravityHydrogenEntry(modelsMap) {
  return antigravityCatalogueModelEntry(modelsMap, /^gemini-4-hydrogen(?:-|$)/i, "Gemini Hydrogen", "agy-g4hydrogen");
}

// Gemini 4 Neon (2026-11-18) shares the Gemini 5h bucket and is likewise only
// exposed via the daily fetchAvailableModels catalogue with the newer AGY UA.
export function antigravityNeonEntry(modelsMap) {
  return antigravityCatalogueModelEntry(modelsMap, /^gemini-4-neon(?:-|$)/i, "Gemini Neon", "agy-g4neon");
}

// Gemini 4 Argon moved onto the shared Gemini 5h bucket (verified 2026-11-24):
// the catalogue lists gemini-4-argon-* with the same quotaInfo as Flash/Neon/
// Hydrogen, while the quota summary stopped returning its weekly group. Read
// the model's own catalogue bucket when the summary has nothing, and keep a
// distinct 5h window id so rollover alerts never treat it as durable.
export function antigravityArgonEntry(modelsMap) {
  return antigravityCatalogueModelEntry(modelsMap, /^gemini-4-argon(?:-|$)/i, "G4Argon", "agy-g4argon-5h");
}

// Gemini 4 Carbon carries a live quota since 2026-11-24 and is in the
// account's model picker (Dave asked for the row the same day). Like Neon and
// Hydrogen it shares the Gemini 5h bucket and is invisible to the pinned CLI's
// older UA, so it is read from the catalogue's gemini-4-carbon-* bucket.
export function antigravityCarbonEntry(modelsMap) {
  return antigravityCatalogueModelEntry(modelsMap, /^gemini-4-carbon(?:-|$)/i, "Gemini Carbon", "agy-g4carbon");
}

// GPT-OSS is not an Antigravity model Dave uses. The host quota config may
// still ask the CLI for it, so drop it at the display boundary before the
// card and alert code see it. The id is spelled "GPT-OSS" in display output
// and "GPTOSS" in the host config - match both.
export function filterAntigravityDisplayEntries(entries) {
  return (entries || []).filter(e => e && !/gpt[-_]?oss/i.test(String(e.name || "")));
}

// v1internal:retrieveUserQuotaSummary (UA antigravity/cli/1.4.7+) publishes
// family groups. Gemini 4 Argon used to have its own group here and was absent
// from the old fetchAvailableModels / retrieveUserQuota endpoints the quota CLI
// still uses, which is why the card used to say Google hid the model. Since
// 2026-11-24 the summary no longer returns that group (see
// antigravityArgonEntry); this stays for when Google publishes it again. Return
// a publishable percent entry for the Argon bucket, or null when the summary
// has no usable (non-disabled) Argon window.
export function antigravityQuotaSummaryArgon(body) {
  const groups = Array.isArray(body?.groups) ? body.groups : [];
  for (const group of groups) {
    if (!group) continue;
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    const isArgon = /argon/i.test(String(group.displayName || "")) ||
      buckets.some(b => b && /argon/i.test(`${b.bucketId || ""} ${b.displayName || ""}`));
    if (!isArgon) continue;
    for (const bucket of buckets) {
      if (!bucket || bucket.disabled) continue;
      if (typeof bucket.remainingFraction !== "number" || !Number.isFinite(bucket.remainingFraction)) continue;
      const resetAt = typeof bucket.resetTime === "string" && bucket.resetTime.trim()
        ? bucket.resetTime.trim()
        : undefined;
      return {
        name: "G4Argon",
        renderType: "percent",
        percentRemaining: Math.round(Math.max(0, Math.min(1, bucket.remainingFraction)) * 100),
        resetAt,
        window: "agy-g4argon",
      };
    }
  }
  return null;
}

// One walk over the summary's usable (non-disabled) buckets of one window
// kind, in API order. `is3p` marks the Claude/GPT family ("3p" = third-party).
function* antigravitySummaryBuckets(body, kind) {
  const groups = Array.isArray(body?.groups) ? body.groups : [];
  for (const group of groups) {
    if (!group) continue;
    const groupName = String(group.displayName || "");
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const bucket of buckets) {
      if (!bucket || bucket.disabled) continue;
      const bucketId = String(bucket.bucketId || "");
      const bucketName = String(bucket.displayName || "");
      const is3p = /claude|gpt|3p/i.test(groupName) || /(?:^|-)3p(?:-|$)/i.test(bucketId);
      const wanted = kind === "weekly"
        ? (/weekly/i.test(bucketId) || /weekly/i.test(bucketName))
        : (/5h/i.test(bucketId) || /5\s*hour/i.test(bucketName) || /^5h$/i.test(String(bucket.window || "")));
      if (!wanted) continue;
      if (typeof bucket.remainingFraction !== "number" || !Number.isFinite(bucket.remainingFraction)) continue;
      yield { groupName, bucket, bucketId, is3p };
    }
  }
}

// A bucket with no resetTime is a real reading, not a placeholder: the
// Antigravity app's View Usage panel shows "100% left" with no reset line for
// an unused group (checked against the panel 2026-11-24). Publish it as is.
function summaryBucketEntry(bucket, name, window) {
  const resetAt = typeof bucket.resetTime === "string" && bucket.resetTime.trim() ? bucket.resetTime.trim() : "";
  return {
    name,
    renderType: "percent",
    percentRemaining: Math.round(Math.max(0, Math.min(1, bucket.remainingFraction)) * 100),
    ...(resetAt ? { resetAt } : {}),
    window,
  };
}

// The summary's weekly buckets are the durable plan allowances (verified live
// 2026-11-12: Gemini weekly 74.4% left while every per-model row read 100%).
// Argon has its own entry, so this returns the other groups' weekly rows.
export function antigravityQuotaSummaryWeekly(body) {
  const out = [];
  for (const { groupName, bucket, bucketId, is3p } of antigravitySummaryBuckets(body, "weekly")) {
    if (/argon/i.test(groupName) || /argon/i.test(bucketId)) continue;
    out.push(summaryBucketEntry(bucket, is3p ? "Claude/GPT weekly" : "Gemini weekly", is3p ? "agy-3p-weekly" : "agy-gemini-weekly"));
  }
  return out;
}

// The 5h buckets of the non-Gemini groups. The Gemini Models group's 5h bucket
// is already on the card as the per-model rows (Flash, Image, Neon, Hydrogen,
// Carbon, Argon all share it), so only a group without per-model rows — today
// Claude and GPT — needs its own 5h row.
export function antigravityQuotaSummaryFiveHour(body) {
  const out = [];
  for (const { groupName, bucket, bucketId, is3p } of antigravitySummaryBuckets(body, "5h")) {
    if (/gemini|argon/i.test(groupName) || /argon/i.test(bucketId) || /^gemini-/i.test(bucketId)) continue;
    const slug = groupName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    out.push(summaryBucketEntry(bucket, is3p ? "Claude/GPT 5h" : `${groupName} 5h`, is3p ? "agy-3p-5h" : `agy-${slug || "group"}-5h`));
  }
  return out;
}

// Only the picker and image list describe user-facing models. Internal Flash
// aliases can survive in models long after the chat option has disappeared.
export function antigravityPickerRows(catalogue, summary) {
  const sorts = Array.isArray(catalogue?.agentModelSorts) ? catalogue.agentModelSorts : [];
  const groups = sorts.flatMap(s => s?.groups || []);
  const picker = groups.flatMap(g => g?.modelIds || []);
  if (!picker.length || !catalogue?.models) return null;
  const images = new Set(Array.isArray(catalogue.imageGenerationModelIds) ? catalogue.imageGenerationModelIds : []);
  const rows = new Map();
  const thirdParty = new Set();
  const buckets = summary?.groups?.flatMap(g => g?.buckets || []) || [];
  const weekly = buckets.find(b => b?.bucketId === "gemini-weekly" && !b.disabled);
  const short = buckets.find(b => b?.bucketId === "gemini-5h");
  const capped = weekly?.remainingFraction === 0 && short?.disabled === true;
  for (const id of [...picker, ...images]) {
    if (typeof id !== "string" || !/^[a-z0-9.-]+$/i.test(id) || /-disabled$/i.test(id)) continue;
    const model = catalogue.models[id];
    if (!model || model.disabled || typeof model.displayName !== "string") continue;
    const label = model.displayName.replace(/\s*\((?:x?high|medium|low)\)$/i, "").trim();
    if (/^claude-/i.test(id)) {
      thirdParty.add(label);
      continue;
    }
    if (!/^gemini-/.test(id) || !label) continue;
    const base = id.replace(/-(?:x?high|medium|low)$/, "");
    const window = ({
      "gemini-4-argon": "agy-g4argon-5h", "gemini-3.1-flash-image": "agy-g3image",
      "gemini-3.8-flash": "agy-g3flash",
    })[base] || "agy-" + base.replace(/^gemini-(\d+)-/, "g$1");
    const name = label.replace(/^Gemini 4 /, "Gemini ");
    const quota = model.quotaInfo;
    if (rows.get(window)?.renderType === "percent") continue;
    if (capped && weekly.resetTime && quota?.resetTime === weekly.resetTime) {
      // A reset-only quotaInfo has no fraction. Don't invent a 5h window.
      rows.set(window, { name, window, renderType: "value", value: "Weekly cap" });
    } else if (!capped && Number.isFinite(quota?.remainingFraction)) {
      rows.set(window, { ...summaryBucketEntry(quota, name, window), sharedGemini: true });
    } else if (quota && !rows.has(window)) {
      rows.set(window, { name, window, renderType: "value", value: "No percentage" });
    }
  }
  if (!rows.size) return null;
  const entries = [...rows.values()];
  if (!entries.some(e => e.renderType === "percent") && !short?.disabled && Number.isFinite(short?.remainingFraction)) {
    entries.push(summaryBucketEntry(short, "Gemini 5h", "agy-gemini-5h"));
  }
  return { entries, thirdParty: [...thirdParty], capped };
}

const MAX_RETAIN_AGE_MS = 24 * 60 * 60 * 1000;

export function retainSkippedProviders(newProviders, prevRecord, now = Date.now()) {
  const merged = { ...(newProviders || {}) };
  const prevProviders = prevRecord?.envelope?.providers;
  const prevAt = Number(prevRecord?.receivedAt);
  if (!prevProviders || typeof prevProviders !== "object") return merged;
  if (!Number.isFinite(prevAt) || now - prevAt > MAX_RETAIN_AGE_MS) return merged;
  for (const [id, prov] of Object.entries(prevProviders)) {
    if (!merged[id] && prov && (prov.status === "ok" || prov.status === "partial")) {
      merged[id] = prov;
    }
  }
  return merged;
}

// Google (Antigravity) plan probe.
//
// The daily summary supplies plan windows. The model picker and image list
// distinguish offered models from internal aliases in fetchAvailableModels.
//
// Credentials come from the files the antigravity plugin already owns: the
// account store (refresh token + project) and the plugin's companion package
// (Google's public OAuth client id/secret, which is baked into that npm
// package — the quota CLI reads the same file). Nothing is copied, written, or
// logged: no token, email, or client secret ever leaves this module.

import { readFileSync, readdirSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { randomUUID } from "crypto";
import {
  antigravityPickerRows, isConstantAntigravityReport, renameAntigravityDisplayEntries,
  filterAntigravityDisplayEntries, antigravityArgonEntry, antigravityCarbonEntry,
  antigravityHydrogenEntry, antigravityNeonEntry, antigravityQuotaSummaryArgon,
  antigravityQuotaSummaryFiveHour, antigravityQuotaSummaryWeekly,
} from "./quota-parsers.mjs";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const LOAD_CODE_ASSIST_URL = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
// Host order matters: the daily host is what Antigravity's own client reads,
// and production can serve stale buckets. Verified live 2026-11-08 with the
// same token/project/UA: production answered G4Argon 0.84% with a 22 h reset
// while daily answered 85% with the 15 Nov weekly reset shown in the desktop
// "View Usage" panel; production's Gemini buckets were frozen at 100% while
// daily matched the panel. Production stays only as a fallback.
export const QUOTA_SUMMARY_URLS = [
  "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
  "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
];
// The model catalogue is where a brand-new offering appears first. On
// 2026-11-12 the daily host listed Gemini 4 Hydrogen while production still
// returned the old list, so ask daily first for the same reason as the summary.
export const FETCH_MODELS_URLS = [
  "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
  "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
];
const QUOTA_SUMMARY_UA = "antigravity/cli/1.4.7 darwin/amd64";
const USER_AGENT = "antigravity/1.11.9 linux/x64";
const PROBE_TIMEOUT_MS = 15000;

function accountsPathCandidates() {
  return [
    process.env.AIUD_ANTIGRAVITY_ACCOUNTS,
    join(homedir(), ".config", "opencode", "antigravity-accounts.json"),
    join(homedir(), ".local", "share", "opencode", "antigravity-accounts.json"),
  ].filter(Boolean);
}

function constantsPathCandidates() {
  const out = [process.env.AIUD_ANTIGRAVITY_CONSTANTS].filter(Boolean);
  const packagesDir = join(homedir(), ".cache", "opencode", "packages");
  try {
    for (const dir of readdirSync(packagesDir)) {
      if (!dir.startsWith("opencode-antigravity-auth@")) continue;
      out.push(join(packagesDir, dir, "node_modules", "opencode-antigravity-auth", "dist", "src", "constants.js"));
    }
  } catch {
    // No plugin cache: the caller falls back to the generic placeholder message.
  }
  return out;
}

function readAccount() {
  for (const path of accountsPathCandidates()) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      continue;
    }
    const accounts = Array.isArray(parsed?.accounts) ? parsed.accounts : (Array.isArray(parsed) ? parsed : []);
    const usable = accounts.find(a => a && a.refreshToken && (a.projectId || a.managedProjectId || a.quotaProjectId));
    if (usable) return { refreshToken: usable.refreshToken, projectId: usable.managedProjectId || usable.quotaProjectId || usable.projectId };
  }
  return null;
}

// Google's Antigravity OAuth client is public and ships inside the plugin's
// companion package; only the two values are read, and only ever passed on.
function readClientCredentials() {
  for (const path of constantsPathCandidates()) {
    let source;
    try {
      source = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    const id = /ANTIGRAVITY_CLIENT_ID\s*[:=]\s*["'`]([^"'`]+)["'`]/.exec(source);
    const secret = /ANTIGRAVITY_CLIENT_SECRET\s*[:=]\s*["'`]([^"'`]+)["'`]/.exec(source);
    if (id && secret) return { clientId: id[1], clientSecret: secret[1] };
  }
  return null;
}

async function post(url, { headers, body, timeoutMs = PROBE_TIMEOUT_MS }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { method: "POST", headers, body, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Returns { ok, tier, paidTier, upgradeOffered, project, ...found } on success
// and { ok: false, error, ...found } on failure, where `found` carries whatever
// was read before the outcome and is identical in both:
//   picker - offered Gemini rows and third-party names from the catalogue.
//   argon - a separate summary bucket if present. Without picker metadata
//       the named model helpers provide fallback rows for older catalogues.
//   weekly, fiveHour   - the summary's group buckets. This is the source the
//       Antigravity app's View Usage panel shows, so it is the authority for
//       the Claude/GPT family (panel checked 2026-11-24).
// A failed plan probe must never take the collector down or change what it
// publishes.
export async function probeGooglePlan() {
  const found = { picker: null, argon: null, argonSource: null, hydrogen: null, neon: null, carbon: null, weekly: [], fiveHour: [] };
  const fail = error => ({ ok: false, error, ...found });
  try {
    const account = readAccount();
    if (!account) return fail("no Antigravity account store on this host");
    const credentials = readClientCredentials();
    if (!credentials) return fail("Antigravity plugin companion not found");

    const tokenResponse = await post(TOKEN_URL, {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: credentials.clientId,
        client_secret: credentials.clientSecret,
        refresh_token: account.refreshToken,
        grant_type: "refresh_token",
      }),
    });
    if (!tokenResponse.ok) return fail("Antigravity token refresh HTTP " + tokenResponse.status);
    const token = await tokenResponse.json().catch(() => null);
    if (!token?.access_token) return fail("Antigravity token refresh returned no access token");

    async function readDailyFirst(urls, usable) {
      for (const url of urls) {
        try {
          const response = await post(url, {
            headers: {
              Authorization: "Bearer " + token.access_token,
              "Content-Type": "application/json",
              "User-Agent": QUOTA_SUMMARY_UA,
              "x-activity-request-id": randomUUID(),
            },
            body: JSON.stringify({ project: account.projectId }),
          });
          if (!response.ok) continue;
          const data = await response.json();
          if (usable(data)) return data;
        } catch {
          // A failed request can fall back. An absent model is not a failure.
        }
      }
      return null;
    }
    const [summary, catalogue] = await Promise.all([
      readDailyFirst(QUOTA_SUMMARY_URLS, d => d?.groups?.some(g => g?.buckets?.length)),
      readDailyFirst(FETCH_MODELS_URLS, d => Object.keys(d?.models || {}).length > 0),
    ]);
    found.weekly = antigravityQuotaSummaryWeekly(summary);
    found.fiveHour = antigravityQuotaSummaryFiveHour(summary);
    found.picker = antigravityPickerRows(catalogue, summary);
    found.argon = antigravityQuotaSummaryArgon(summary);
    if (found.argon) found.argonSource = "summary";
    if (!found.picker) {
      const models = catalogue?.models;
      found.neon = antigravityNeonEntry(models);
      found.hydrogen = antigravityHydrogenEntry(models);
      found.carbon = antigravityCarbonEntry(models);
      if (!found.argon) {
        found.argon = antigravityArgonEntry(models);
        if (found.argon) found.argonSource = "catalogue";
      }
    }

    const planResponse = await post(LOAD_CODE_ASSIST_URL, {
      headers: { Authorization: "Bearer " + token.access_token, "Content-Type": "application/json", "User-Agent": USER_AGENT },
      body: JSON.stringify({ cloudaicompanionProject: account.projectId }),
    });
    if (!planResponse.ok) return fail("loadCodeAssist HTTP " + planResponse.status);
    const plan = await planResponse.json().catch(() => null);
    const tier = plan?.currentTier?.id || null;
    if (!tier) return fail("loadCodeAssist returned no tier");
    // Google's upsell text embeds the account email in a URL, so only its
    // presence is read; the wording is never published.
    const upgradeOffered = Boolean(plan?.currentTier?.upgradeSubscriptionUri || plan?.currentTier?.upgradeSubscriptionText);
    const paid = plan?.paidTier;
    return {
      ok: true,
      tier,
      paidTier: typeof paid === "string" ? paid : (paid?.id || null),
      upgradeOffered,
      project: account.projectId,
      ...found,
    };
  } catch (error) {
    return fail(String(error?.message || error).slice(0, 160));
  }
}

// Use the live picker even when the older CLI no longer recognises any model.
export function antigravityReport(plan, cli = null) {
  const summary = [...plan.weekly, ...plan.fiveHour];
  const hasWeekly = summary.some(e => e.window === "agy-gemini-weekly");
  const thirdParty = summary.some(e => e.window.startsWith("agy-3p-"));
  let entries = plan.picker ? [...plan.picker.entries] : [
    ...renameAntigravityDisplayEntries(filterAntigravityDisplayEntries(cli?.entries)),
    ...[plan.neon, plan.carbon, plan.hydrogen].filter(Boolean),
  ];
  if (thirdParty) entries = entries.filter(e => e.window !== "agy-claude");
  if (plan.argon) {
    entries = entries.filter(e => !/^agy-g4argon/.test(e.window));
    entries.push(plan.argon);
  }
  const notes = [];
  if (plan.picker?.capped) notes.push("Weekly limit reached. The Gemini 5h limit is inactive.");
  else if (isConstantAntigravityReport(entries)) notes.push("Google AI Pro · live quota");
  if (thirdParty && plan.picker?.thirdParty.length) notes.push(plan.picker.thirdParty.join(" & "));
  entries.push(...summary);
  if (!entries.some(e => e.renderType === "percent" && !/claude|3p/i.test(e.window))) return null;
  return {
    label: "google-antigravity", entries,
    status: plan.picker && hasWeekly && thirdParty ? "ok" : "partial",
    ...(notes.length ? { note: notes.join(" · ") } : {}),
  };
}

// Card text for the placeholder state: what Google actually said, and where the
// fix actually lives. Re-authenticating does NOT clear this state (verified
// 2026-09-22, DECISIONS.md) — the wording must not send anyone down that path.
export function antigravityPlaceholderMessage(plan) {
  const parts = [];
  if (plan?.ok && plan.paidTier && plan.paidTier !== plan.tier) {
    parts.push(`Google's API answers "${plan.tier}" for this account while naming "${plan.paidTier}" as its paid tier — the account's active AI subscription is not linked into Antigravity's entitlement system right now`);
  } else if (plan?.ok) {
    parts.push(`Google treats this Antigravity account as "${plan.tier}" with no metered allowance${plan.upgradeOffered ? " (and offers it a paid-plan upgrade)" : ""}`);
  } else {
    parts.push("Google reports a constant full allowance for this Antigravity account (unmetered placeholder)");
  }
  parts.push("every model pinned to 100% with one rolling 5 h reset, so no real window can be shown");
  parts.push("fix: Google-side entitlement sync, not a login problem — re-adding this Antigravity account on khpi5 changed nothing (verified 2026-09-22); report it to Google (Antigravity Help → Send Feedback, or discuss.ai.google.dev) and this card recovers by itself");
  return parts.join(" · ");
}

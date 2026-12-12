import test from 'node:test';
import assert from 'node:assert/strict';
import {
  zaiLimitWindow,
  zaiRemainingPercent,
  parseZaiSubscription,
  isConstantAntigravityReport,
  parseAnthropicOAuthUsage,
  extractAntigravityModelEntries,
  filterAntigravityDisplayEntries,
  renameAntigravityDisplayEntries,
  antigravityHydrogenEntry,
  antigravityNeonEntry,
  antigravityArgonEntry,
  antigravityCarbonEntry,
  antigravityPickerRows,
  parseCodexUsage,
  antigravityQuotaSummaryArgon,
  antigravityQuotaSummaryWeekly,
  antigravityQuotaSummaryFiveHour,
  retainSkippedProviders,
  isoFrom,
} from './quota-parsers.mjs';

const pct = (percentRemaining, resetAt, name = 'Window') => ({ name, window: 'agy-test', renderType: 'percent', percentRemaining, resetAt });

// Live v1internal:retrieveUserQuotaSummary shape on the daily host,
// 2026-11-24T20:14Z: the Gemini group is in use, the Claude/GPT group is
// unused (exactly 100%, no resetTime, no description) — and the Antigravity
// app's View Usage panel showed the same figures for both groups.
const SUMMARY_LIVE_2026_11_24 = {
  groups: [
    {
      displayName: 'Gemini Models',
      buckets: [
        { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', resetTime: '2026-12-01T08:00:58Z', remainingFraction: 0.9339424 },
        { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', resetTime: '2026-11-24T21:00:58Z', remainingFraction: 0.7832571 },
      ],
    },
    {
      displayName: 'Claude and GPT models',
      buckets: [
        { bucketId: '3p-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 1 },
        { bucketId: '3p-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1 },
      ],
    },
  ],
};

test('zai maps limit rows by unit, not by the type name it last saw', () => {
  // Live 2026-09-21 shape: the credit plans publish CREDIT_LIMIT rows.
  assert.equal(zaiLimitWindow({ type: 'CREDIT_LIMIT', unit: 3 }), 'fiveHour');
  assert.equal(zaiLimitWindow({ type: 'CREDIT_LIMIT', unit: 6 }), 'weekly');
  // The token plans this parser was written for must keep working.
  assert.equal(zaiLimitWindow({ type: 'TOKENS_LIMIT', unit: 3 }), 'fiveHour');
  assert.equal(zaiLimitWindow({ type: 'TOKENS_LIMIT', unit: 6 }), 'weekly');
  assert.equal(zaiLimitWindow({ type: 'TIME_LIMIT' }), 'mcp');
  assert.equal(zaiLimitWindow({ type: 'CREDIT_LIMIT', unit: 99 }), null);
  assert.equal(zaiLimitWindow({ type: 'SOMETHING_ELSE', unit: 3 }), null);
  assert.equal(zaiLimitWindow(undefined), null);
});

test('zai prefers exact remaining/usage over the floored percentage', () => {
  // Live "lite" weekly row: 1960 of 2000 credits left reads 98% remaining, while
  // the API's own `percentage` (share used, floored) only reports "1".
  const row = { type: 'CREDIT_LIMIT', unit: 6, usage: 2000, currentValue: 39, remaining: 1960, percentage: 1 };
  assert.equal(zaiRemainingPercent(row), 98);
  assert.equal(zaiRemainingPercent({ type: 'CREDIT_LIMIT', unit: 6, percentage: 1 }), 99);
  assert.equal(zaiRemainingPercent({ type: 'CREDIT_LIMIT', unit: 6, usage: 100, currentValue: 40, percentage: 30 }), 60);
  assert.equal(zaiRemainingPercent({ type: 'TIME_LIMIT', percentage: 25 }), 75);
  assert.equal(zaiRemainingPercent({ type: 'TIME_LIMIT', percentage: 0 }), 100);
  assert.equal(zaiRemainingPercent({ type: 'CREDIT_LIMIT', unit: 3, usage: 100, currentValue: 240 }), 0);
  assert.equal(zaiRemainingPercent({ type: 'CREDIT_LIMIT', unit: 3 }), null);
});

test('antigravity placeholder detection matches only the constant full report', () => {
  const reset = new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString();
  const placeholder = [pct(100, reset, 'G3Pro'), pct(100, reset, 'G3Flash'), pct(100, reset, 'Claude')];
  assert.equal(isConstantAntigravityReport(placeholder), true);

  // Any real signal has to survive: a moved window, its own reset times, a
  // server-stamped rate-limit reset, or a single window.
  assert.equal(isConstantAntigravityReport([pct(92, reset, 'G3Pro'), pct(100, reset, 'G3Flash')]), false);
  assert.equal(isConstantAntigravityReport([pct(100, reset), pct(100, new Date(Date.now() + 4 * 3600e3).toISOString())]), false);
  assert.equal(isConstantAntigravityReport([pct(0, reset, 'Claude'), pct(0, reset, 'G3Flash')]), false);
  assert.equal(isConstantAntigravityReport([pct(100, reset)]), false);
  assert.equal(isConstantAntigravityReport([pct(100, new Date(Date.now() + 7 * 24 * 3600e3).toISOString())]), false);
  assert.equal(isConstantAntigravityReport([]), false);
  assert.equal(isConstantAntigravityReport(undefined), false);
});

test('parseAnthropicOAuthUsage parses live /api/oauth/usage payload and weekly breakdown note', () => {
  const payload = {
    five_hour: { utilization: 0, resets_at: null },
    seven_day: { utilization: 100, resets_at: '2026-10-19T02:59:59.512302+00:00' },
    seven_day_breakdown: {
      rows: [
        { key: 'claude_code', display_name: 'Claude Code', percent: 97 },
        { key: 'chat', display_name: 'Chats', percent: 0 },
        { key: 'cowork', display_name: 'Cowork', percent: 3 },
      ],
    },
  };
  const parsed = parseAnthropicOAuthUsage(payload);
  assert.deepEqual(parsed, {
    status: 'ok',
    label: 'anthropic',
    entries: [
      { name: '5h', renderType: 'percent', percentRemaining: 100, resetAt: undefined, window: '5h' },
      { name: 'Weekly', renderType: 'percent', percentRemaining: 0, resetAt: '2026-10-19T02:59:59.512Z', window: 'weekly', limited: true },
    ],
    note: 'weekly usage: Claude Code 97% · Cowork 3%',
  });
  assert.equal(parseAnthropicOAuthUsage({}), null);
  assert.equal(parseAnthropicOAuthUsage(null), null);
});

test('extractAntigravityModelEntries maps the current Google offerings', () => {
  const models = {
    'gemini-4-argon': { quotaInfo: { remainingFraction: 0.85, resetTime: '2026-10-17T11:13:07Z' } },
    'gemini-3.1-pro-high': { quotaInfo: { remainingFraction: 1, resetTime: '2026-10-17T11:13:07Z' } },
    'gemini-3.8-flash-tiered': { quotaInfo: { remainingFraction: 1, resetTime: '2026-10-17T11:13:07Z' } },
    'claude-opus-5-5-high': { quotaInfo: { remainingFraction: 0.4999584, resetTime: '2026-10-22T07:21:22Z' } },
    'gemini-3.1-flash-image': { quotaInfo: { remainingFraction: 1, resetTime: '2026-10-17T11:13:07Z' } },
    'gemini-4-hydrogen-high': { quotaInfo: { remainingFraction: 1, resetTime: '2026-10-17T11:13:07Z' } },
    'gemini-4-neon-high': { quotaInfo: { remainingFraction: 1, resetTime: '2026-10-17T11:13:07Z' } },
    'gpt-oss-120b-medium': { quotaInfo: { remainingFraction: 0.4999584, resetTime: '2026-10-22T07:21:22Z' } },
  };
  const entries = extractAntigravityModelEntries(models);
  assert.deepEqual(entries, [
    { name: 'G4Argon', renderType: 'percent', percentRemaining: 85, resetAt: '2026-10-17T11:13:07Z', window: 'agy-g4argon' },
    { name: 'G3Pro', renderType: 'percent', percentRemaining: 100, resetAt: '2026-10-17T11:13:07Z', window: 'agy-g3pro' },
    { name: 'Gemini Flash', renderType: 'percent', percentRemaining: 100, resetAt: '2026-10-17T11:13:07Z', window: 'agy-g3flash' },
    { name: 'Claude', renderType: 'percent', percentRemaining: 50, resetAt: '2026-10-22T07:21:22Z', window: 'agy-claude' },
    { name: 'Gemini Image', renderType: 'percent', percentRemaining: 100, resetAt: '2026-10-17T11:13:07Z', window: 'agy-g3image' },
    { name: 'Gemini Hydrogen', renderType: 'percent', percentRemaining: 100, resetAt: '2026-10-17T11:13:07Z', window: 'agy-g4hydrogen' },
    { name: 'Gemini Neon', renderType: 'percent', percentRemaining: 100, resetAt: '2026-10-17T11:13:07Z', window: 'agy-g4neon' },
  ]);
});

test('antigravity display names follow the current Google catalogue', () => {
  const entries = [
    { name: 'G3Flash', renderType: 'percent', percentRemaining: 82, window: 'agy-g3flash' },
    { name: 'G3Image', renderType: 'percent', percentRemaining: 82, window: 'agy-g3image' },
    { name: 'Claude', renderType: 'percent', percentRemaining: 100, window: 'agy-claude' },
    { name: 'G4Argon', renderType: 'percent', percentRemaining: 13, window: 'agy-g4argon' },
    { name: 'Gemini weekly', renderType: 'percent', percentRemaining: 70, window: 'agy-gemini-weekly' },
  ];
  assert.deepEqual(renameAntigravityDisplayEntries(entries).map(e => e.name), [
    'Gemini Flash', 'Gemini Image', 'Claude', 'G4Argon', 'Gemini weekly',
  ]);
  // The rename must not mutate the parsed entries in place.
  assert.equal(entries[0].name, 'G3Flash');
  assert.deepEqual(renameAntigravityDisplayEntries(undefined), []);
});

test('antigravity model catalogue exposes the new Gemini 4 Hydrogen offering', () => {
  // Live 2026-11-12 shape: Hydrogen exists only on the daily host with the
  // antigravity/cli UA, and shares the Gemini 5h bucket (83% left) with Flash.
  const models = {
    'gemini-4-hydrogen-high': { displayName: 'Gemini 4 Hydrogen (High)', quotaInfo: { remainingFraction: 0.83097184, resetTime: '2026-11-13T01:53:54Z' } },
    'gemini-4-argon-high': { quotaInfo: { remainingFraction: 0.13292453, resetTime: '2026-11-15T18:57:30Z' } },
  };
  assert.deepEqual(antigravityHydrogenEntry(models), {
    name: 'Gemini Hydrogen', renderType: 'percent', percentRemaining: 83,
    resetAt: '2026-11-13T01:53:54Z', window: 'agy-g4hydrogen',
  });
  assert.equal(antigravityHydrogenEntry({}), null);
  assert.equal(antigravityHydrogenEntry(null), null);
  // Gemini 4 Carbon is listed but disabled (no quotaInfo): never invent a row.
  assert.equal(antigravityHydrogenEntry({ 'gemini-4-carbon-disabled': { displayName: 'Gemini 4 Carbon' } }), null);
});

test('antigravity model catalogue exposes the new Gemini 4 Neon offering', () => {
  // Live 2026-11-18 shape: Gemini 4 Neon shares the Gemini 5h bucket on the daily host.
  const models = {
    'gemini-4-neon-xhigh': { displayName: 'Gemini 4 Neon (XHigh)', quotaInfo: { remainingFraction: 0.33500674, resetTime: '2026-11-19T00:08:20Z' } },
    'gemini-4-neon-high': { displayName: 'Gemini 4 Neon (High)', quotaInfo: { remainingFraction: 0.33500674, resetTime: '2026-11-19T00:08:20Z' } },
    'gemini-4-neon-medium': { displayName: 'Gemini 4 Neon (Medium)', quotaInfo: { remainingFraction: 0.33500674, resetTime: '2026-11-19T00:08:20Z' } },
    'gemini-4-neon-low': { displayName: 'Gemini 4 Neon (Low)', quotaInfo: { remainingFraction: 0.33500674, resetTime: '2026-11-19T00:08:20Z' } },
    'gemini-4-carbon-disabled': { displayName: 'Gemini 4 Carbon', quotaInfo: null },
  };
  assert.deepEqual(antigravityNeonEntry(models), {
    name: 'Gemini Neon', renderType: 'percent', percentRemaining: 34,
    resetAt: '2026-11-19T00:08:20Z', window: 'agy-g4neon',
  });
  assert.equal(antigravityNeonEntry({ 'gemini-4-carbon-disabled': { displayName: 'Gemini 4 Carbon', quotaInfo: null } }), null);
  assert.equal(antigravityNeonEntry({}), null);
  assert.equal(antigravityNeonEntry(null), null);
});

test('antigravity model catalogue exposes Gemini 4 Argon on the shared 5h bucket', () => {
  // Live 2026-11-24 shape: the quota summary stopped returning the Argon
  // group, while the daily catalogue lists gemini-4-argon-* at the same 81% /
  // 5h reset as Flash, Neon and Hydrogen. The row must come from the catalogue
  // and stay a short window, not the old weekly agy-g4argon.
  const models = {
    'gemini-4-argon-high': { displayName: 'Gemini 4 Argon (High)', quotaInfo: { remainingFraction: 0.8091044, resetTime: '2026-11-24T21:00:58Z' } },
    'gemini-4-argon-medium': { displayName: 'Gemini 4 Argon (Medium)', quotaInfo: { remainingFraction: 0.8091044, resetTime: '2026-11-24T21:00:58Z' } },
    'gemini-4-neon-high': { displayName: 'Gemini 4 Neon (High)', quotaInfo: { remainingFraction: 0.8091044, resetTime: '2026-11-24T21:00:58Z' } },
  };
  assert.deepEqual(antigravityArgonEntry(models), {
    name: 'G4Argon', renderType: 'percent', percentRemaining: 81,
    resetAt: '2026-11-24T21:00:58Z', window: 'agy-g4argon-5h',
  });
  assert.equal(antigravityArgonEntry({ 'gemini-4-argon-high': { quotaInfo: null } }), null);
  assert.equal(antigravityArgonEntry({}), null);
  assert.equal(antigravityArgonEntry(null), null);
});

test('antigravity model catalogue exposes Gemini 4 Carbon on the shared 5h bucket', () => {
  // Live 2026-11-24 shape: Google enabled Carbon (tag "New") and lists it in
  // the account's picker; it shares the Gemini 5h bucket with Neon/Hydrogen.
  const models = {
    'gemini-4-carbon-high': { displayName: 'Gemini 4 Carbon (High)', tagTitle: 'New', quotaInfo: { remainingFraction: 0.7832571, resetTime: '2026-11-24T21:00:58Z' } },
    'gemini-4-carbon-medium': { displayName: 'Gemini 4 Carbon (Medium)', tagTitle: 'New', quotaInfo: { remainingFraction: 0.7832571, resetTime: '2026-11-24T21:00:58Z' } },
    'gemini-4-neon-high': { quotaInfo: { remainingFraction: 0.7832571, resetTime: '2026-11-24T21:00:58Z' } },
  };
  assert.deepEqual(antigravityCarbonEntry(models), {
    name: 'Gemini Carbon', renderType: 'percent', percentRemaining: 78,
    resetAt: '2026-11-24T21:00:58Z', window: 'agy-g4carbon',
  });
  // Before 2026-11-24 Carbon was listed as *-disabled with no quotaInfo.
  assert.equal(antigravityCarbonEntry({ 'gemini-4-carbon-disabled': { displayName: 'Gemini 4 Carbon', quotaInfo: null } }), null);
  assert.equal(antigravityCarbonEntry({}), null);
  assert.equal(antigravityCarbonEntry(null), null);
});

test('antigravity display drops GPT-OSS even when the host probe returns it', () => {
  const entries = [
    { name: 'Claude', renderType: 'percent', percentRemaining: 0, window: 'agy-claude' },
    { name: 'GPT-OSS', renderType: 'percent', percentRemaining: 0, window: 'agy-gptoss' },
    { name: 'gpt-oss-120b-medium', renderType: 'percent', percentRemaining: 50, window: 'agy-gptoss' },
  ];
  assert.deepEqual(filterAntigravityDisplayEntries(entries).map(e => e.name), ['Claude']);
  assert.deepEqual(filterAntigravityDisplayEntries(undefined), []);
});

test('antigravity quota summary exposes the live G4Argon weekly bucket', () => {
  // Live shape from v1internal:retrieveUserQuotaSummary with UA
  // antigravity/cli/1.4.7 (2026-10-30): the old fetchAvailableModels /
  // retrieveUserQuota endpoints omit Argon entirely, but the summary endpoint
  // returns it as its own group.
  const body = {
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.35419062, resetTime: '2026-10-30T22:02:38Z' },
          { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1, resetTime: '2026-10-30T12:12:07Z' },
        ],
      },
      {
        displayName: 'Claude and GPT models',
        buckets: [
          { bucketId: '3p-weekly', remainingFraction: 0, resetTime: '2026-11-05T07:21:22Z' },
          { bucketId: '3p-5h', remainingFraction: 0.1930904, disabled: true },
        ],
      },
      {
        displayName: 'Gemini 4 Argon',
        buckets: [
          { bucketId: 'gemini-argon-wtu-weekly', displayName: 'Gemini 4 Argon Weekly Limit', window: 'weekly', remainingFraction: 0.0773376, resetTime: '2026-11-01T07:06:50Z' },
        ],
      },
    ],
  };
  assert.deepEqual(antigravityQuotaSummaryArgon(body), {
    name: 'G4Argon',
    renderType: 'percent',
    percentRemaining: 8,
    resetAt: '2026-11-01T07:06:50Z',
    window: 'agy-g4argon',
  });

  // The old User-Agent response contains only Claude/GPT; no Argon row.
  assert.equal(antigravityQuotaSummaryArgon({ groups: [{ displayName: 'Claude and GPT models', buckets: [{ bucketId: '3p-weekly', remainingFraction: 0 }] }] }), null);
  // A disabled Argon bucket is not a usable allowance.
  assert.equal(antigravityQuotaSummaryArgon({ groups: [{ displayName: 'Gemini 4 Argon', buckets: [{ remainingFraction: 0.5, disabled: true }] }] }), null);
  assert.equal(antigravityQuotaSummaryArgon({}), null);
  assert.equal(antigravityQuotaSummaryArgon(null), null);
});

test('antigravity quota summary exposes the plan-level weekly buckets, not just Argon', () => {
  // The summary's weekly buckets are the durable Gemini / Claude-GPT
  // allowances. The 5h buckets are already represented by the per-model rows
  // from fetchAvailableModels, and Argon has its own entry, so neither may be
  // duplicated here.
  const body = {
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.35419062, resetTime: '2026-10-30T22:02:38Z' },
          { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1, resetTime: '2026-10-30T12:12:07Z' },
        ],
      },
      {
        displayName: 'Claude and GPT models',
        buckets: [
          { bucketId: '3p-weekly', remainingFraction: 0, resetTime: '2026-11-05T07:21:22Z' },
          { bucketId: '3p-5h', remainingFraction: 0.1930904, disabled: true },
        ],
      },
      {
        displayName: 'Gemini 4 Argon',
        buckets: [
          { bucketId: 'gemini-argon-wtu-weekly', displayName: 'Gemini 4 Argon Weekly Limit', remainingFraction: 0.0773376, resetTime: '2026-11-01T07:06:50Z' },
        ],
      },
    ],
  };
  assert.deepEqual(antigravityQuotaSummaryWeekly(body), [
    {
      name: 'Gemini weekly',
      renderType: 'percent',
      percentRemaining: 35,
      resetAt: '2026-10-30T22:02:38Z',
      window: 'agy-gemini-weekly',
    },
    {
      name: 'Claude/GPT weekly',
      renderType: 'percent',
      percentRemaining: 0,
      resetAt: '2026-11-05T07:21:22Z',
      window: 'agy-3p-weekly',
    },
  ]);

  // A disabled weekly bucket is not a usable allowance.
  assert.deepEqual(antigravityQuotaSummaryWeekly({
    groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly', remainingFraction: 0.5, disabled: true }] }],
  }), []);
  // Live 2026-11-24: an unused group carries no resetTime. The Antigravity
  // app's View Usage panel showed "Weekly limit 100% left" with no reset line
  // for it, so the bucket is a real reading and is published without a reset.
  assert.deepEqual(antigravityQuotaSummaryWeekly(SUMMARY_LIVE_2026_11_24), [
    { name: 'Gemini weekly', renderType: 'percent', percentRemaining: 93, resetAt: '2026-12-01T08:00:58Z', window: 'agy-gemini-weekly' },
    { name: 'Claude/GPT weekly', renderType: 'percent', percentRemaining: 100, window: 'agy-3p-weekly' },
  ]);
  // The Claude/GPT 5h bucket is disabled in the 2026-10-30 shape: nothing to add.
  assert.deepEqual(antigravityQuotaSummaryFiveHour(body), []);
  // A 5h-only response has nothing durable to add.
  assert.deepEqual(antigravityQuotaSummaryWeekly({
    groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', remainingFraction: 1 }] }],
  }), []);
  assert.deepEqual(antigravityQuotaSummaryWeekly({}), []);
  assert.deepEqual(antigravityQuotaSummaryWeekly(null), []);
});

test('antigravity quota summary exposes the Claude/GPT 5h bucket, not the Gemini one', () => {
  // The Gemini Models 5h bucket is already on the card as the per-model rows
  // (Flash, Image, Neon, Hydrogen, Carbon and Argon all share it), so only a
  // group without per-model rows gets a 5h row of its own.
  assert.deepEqual(antigravityQuotaSummaryFiveHour(SUMMARY_LIVE_2026_11_24), [
    { name: 'Claude/GPT 5h', renderType: 'percent', percentRemaining: 100, window: 'agy-3p-5h' },
  ]);
  assert.deepEqual(antigravityQuotaSummaryFiveHour({
    groups: [
      { displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0.5 }] },
      { displayName: 'Gemini 4 Argon', buckets: [{ bucketId: 'gemini-argon-5h', remainingFraction: 0.5 }] },
    ],
  }), []);
  // A disabled 5h bucket is not a usable allowance.
  assert.deepEqual(antigravityQuotaSummaryFiveHour({
    groups: [{ displayName: 'Claude and GPT models', buckets: [{ bucketId: '3p-5h', remainingFraction: 0.2, disabled: true }] }],
  }), []);
  assert.deepEqual(antigravityQuotaSummaryFiveHour({}), []);
  assert.deepEqual(antigravityQuotaSummaryFiveHour(null), []);
});

test('Codex reports availability separately from plan windows and drops identity fields', () => {
  const weekly = { used_percent: 0, limit_window_seconds: 604800, reset_at: 1797663350 };
  const data = { plan_type: 'prolite', email: 'private', rate_limit: { primary_window: weekly },
    model_usage: { 'gpt-6-astra': { available: true }, other: { available: false }, missing: {} } };
  assert.deepEqual(parseCodexUsage(data).entries, [
    { name: 'Weekly', window: 'weekly', renderType: 'percent', percentRemaining: 100, resetAt: new Date(1797663350000).toISOString() },
    { name: 'Plan', renderType: 'value', value: 'prolite' },
    { name: 'gpt-6-astra', renderType: 'value', value: 'Available' },
    { name: 'other', renderType: 'value', value: 'Unavailable' },
  ]);
  data.rate_limit.secondary_window = { used_percent: 32, limit_window_seconds: 18000 };
  assert.equal(parseCodexUsage(data).entries[1].percentRemaining, 68);
  data.rate_limit.secondary_window.limit_window_seconds = 123;
  assert.equal(parseCodexUsage(data), null);
  assert.equal(parseCodexUsage(null), null);
});

test('picker filters internal Flash, separates image models and keeps weekly-capped models visible', () => {
  const resetTime = '2026-12-12T22:11:23Z';
  const model = displayName => ({ displayName, quotaInfo: { resetTime } });
  const catalogue = {
    agentModelSorts: [{ groups: [{ modelIds: ['gemini-4-neon-high', 'gemini-4-neon-low',
      'gemini-4-carbon-medium', 'gemini-4-hydrogen-high', 'claude-opus-5-5-low', 'gemini-4-argon-disabled'] }] }],
    imageGenerationModelIds: ['gemini-nano-banana-3', 'gemini-3.1-flash-image'],
    models: {
      'gemini-4-neon-high': model('Gemini 4 Neon (High)'), 'gemini-4-neon-low': model('Gemini 4 Neon (Low)'),
      'gemini-4-carbon-medium': model('Gemini 4 Carbon (Medium)'), 'gemini-4-hydrogen-high': model('Gemini 4 Hydrogen (High)'),
      'gemini-4-argon-disabled': model('Argon'), 'gemini-3-flash': model('Flash'),
      'gemini-nano-banana-3': model('Nano Banana 3'), 'gemini-3.1-flash-image': model('Gemini 3.1 Flash Image'),
      'claude-opus-5-5-low': model('Claude Opus 5.5 (Low)'),
    },
  };
  const weekly = { bucketId: 'gemini-weekly', remainingFraction: 0, resetTime };
  const short = { bucketId: 'gemini-5h', remainingFraction: 1, disabled: true };
  const summary = { groups: [{ buckets: [weekly, short] }] };
  const rows = antigravityPickerRows(catalogue, summary);
  assert.deepEqual(rows.entries.map(e => e.window), ['agy-g4neon','agy-g4carbon','agy-g4hydrogen','agy-gemini-nano-banana-3','agy-g3image']);
  assert.deepEqual(rows.thirdParty, ['Claude Opus 5.5']);
  assert.ok(rows.entries.every(e => e.renderType === 'value' && e.value === 'Weekly cap'));
  assert.equal(antigravityPickerRows(catalogue, null).entries[0].value, 'No percentage');
  assert.equal(antigravityPickerRows({}, summary), null);
  weekly.remainingFraction = 0.8;
  short.disabled = false;
  short.remainingFraction = 0;
  assert.equal(antigravityPickerRows(catalogue, summary).entries.at(-1).percentRemaining, 0);
  short.remainingFraction = 0.56;
  catalogue.models['gemini-4-neon-low'].quotaInfo.remainingFraction = 0.56;
  const active = antigravityPickerRows(catalogue, summary).entries;
  assert.equal(active.length, 5);
  assert.equal(active[0].percentRemaining, 56);
  assert.equal(active[0].sharedGemini, true);
});

test('retainSkippedProviders preserves recent provider state when a collect skips a provider', () => {
  const now = 1_792_215_643_000;
  const prevRecord = {
    receivedAt: now - 10 * 60 * 1000,
    envelope: {
      providers: {
        anthropic: { status: 'ok', label: 'anthropic', entries: [{ name: 'Weekly', renderType: 'percent', percentRemaining: 0, window: 'weekly' }] },
        openai: { status: 'ok', label: 'openai', entries: [{ name: 'Weekly', renderType: 'percent', percentRemaining: 76, window: 'weekly' }] },
      },
    },
  };
  const merged = retainSkippedProviders(
    { openai: { status: 'ok', label: 'openai', entries: [{ name: 'Weekly', renderType: 'percent', percentRemaining: 75, window: 'weekly' }] } },
    prevRecord,
    now
  );
  assert.equal(merged.openai.entries[0].percentRemaining, 75);
  assert.equal(merged.anthropic.entries[0].percentRemaining, 0);

  // Stale prevRecord (> 24h old) is not carried forward
  const staleMerged = retainSkippedProviders(
    { openai: { status: 'ok', label: 'openai', entries: [] } },
    { ...prevRecord, receivedAt: now - 25 * 3600 * 1000 },
    now
  );
  assert.equal(staleMerged.anthropic, undefined);
});

test('zai subscription parser reads the live annual renewal shape', () => {
  const body = {
    code: 200,
    success: true,
    data: [{
      productName: 'GLM Coding Lite',
      status: 'VALID',
      billingCycle: 'annually',
      autoRenew: 1,
      nextRenewTime: '2027-09-22',
      currentRenewTime: '2026-09-22',
    }],
  };
  assert.deepEqual(parseZaiSubscription(body), {
    productName: 'GLM Coding Lite',
    nextRenewDate: '2027-09-22',
    billingCycle: 'annually',
    autoRenew: true,
  });
});

test('zai subscription parser picks the active row and drops any time from the date', () => {
  const body = {
    data: [
      { productName: 'GLM Coding Lite', status: 'EXPIRED', nextRenewTime: '2025-09-22' },
      { productName: 'GLM Coding Lite', status: 'valid', billingCycle: 'annually', autoRenew: 0, nextRenewTime: '2027-09-22 04:51:32' },
    ],
  };
  assert.deepEqual(parseZaiSubscription(body), {
    productName: 'GLM Coding Lite',
    nextRenewDate: '2027-09-22',
    billingCycle: 'annually',
    autoRenew: false,
  });
});

test('zai subscription parser returns null when no usable active renewal exists', () => {
  assert.equal(parseZaiSubscription(null), null);
  assert.equal(parseZaiSubscription({}), null);
  assert.equal(parseZaiSubscription({ data: [] }), null);
  assert.equal(parseZaiSubscription({ data: [{ status: 'VALID' }] }), null);
  assert.equal(parseZaiSubscription({ data: [{ status: 'VALID', nextRenewTime: 'not-a-date' }] }), null);
  assert.equal(parseZaiSubscription({ data: [{ status: 'EXPIRED', nextRenewTime: '2027-09-22' }] }), null);
});

test('isoFrom accepts epoch/ISO resets and drops malformed values', () => {
  assert.equal(isoFrom(1792788035258), '2026-10-23T20:40:35.258Z');
  assert.equal(isoFrom('1792788035258'), '2026-10-23T20:40:35.258Z');
  assert.equal(isoFrom('2026-10-26T00:00:00.000Z'), '2026-10-26T00:00:00.000Z');
  assert.equal(isoFrom('not-a-date'), undefined);
  assert.equal(isoFrom(undefined), undefined);
  assert.equal(isoFrom(''), undefined);
});

# Decisions — ai-usage-dashboard

Settled, closed questions for this repo. Not a changelog — this file holds the
current position on each question and why. **Check here before proposing to
change, redo, or re-open something.**

Status values: **Active** · **Superseded** · **Historical**.

Cross-repo rule: anything spanning repos (SSH aliases, MCP tooling, alert
routing policy) is decided once in `infra/DECISIONS.md`; this file holds a
pointer, not a restatement.

---

## khpi5 is the deployment target; repo is source of truth — Active

The stack runs on **khpi5** at `/home/dave/stacks/ai-usage-dashboard`
as a full Docker Compose stack (server + collector + optional qwen-browser /
cdp-relay). The target is **not** a git checkout. The workflow is always:

edit in this repo → normalize LF → `scp` changed files to the stack dir →
`docker compose build` the changed images → `up -d` → verify
(collector JSON log + `/api/quota`).

Never patch the host copy live and leave the repo behind; that is how the
truncated-comment drift in `alijar.mjs` / `keepalive-and-collect.sh` (found
2026-08-25) happened.

Path mapping (single tree since 2026-08-30):

| This repo | khpi5 |
|---|---|
| `server.js`, `Dockerfile`, `docker-compose.yml`, `public/` | `/home/dave/stacks/ai-usage-dashboard/<same>` |
| `collector/*` (code + own Dockerfile) | built into image `aiud-collector` |

Secrets (`data/`, `.env`) exist **only** on khpi5. Host credential files
(`~/.claude`, `~/.config/opencode`, `~/.cache/opencode`, `~/.local/share/
opencode`) are bind-mounted into the collector container — mounted, never
copied, so they stay the single source of truth for the interactive CLIs.

**Why:** the 2026-08-25 outage showed what happens otherwise — fixes were
promised repeatedly but never landed end-to-end, and nobody could tell which
copy was real.

## The quota CLI is always spawned with an augmented PATH — Active

Cron's default PATH is `/usr/bin:/bin`. The `claude` binary (needed by the
pinned `@slkiser/opencode-quota` CLI to authenticate Anthropic quota probing)
lives at `/home/dave/.local/bin/claude` — invisible under cron. Result: the
CLI reported `cli_installed: false`, returned no usage entries, and
`collect.mjs` silently skipped the provider, so the Claude card sat dead for
days while the UI hint said "refresh Anthropic login". `runStatusCli()` now
spawns every CLI call with
`PATH=<homedir>/.local/bin:/usr/local/bin:<inherited PATH>` regardless of who
invoked it (cron, SSH, manual).

Do not "fix" this by editing the crontab PATH instead — code-level env makes
the collector invocation-context-proof (cron, systemd timer, manual run all
behave identically).

**Why:** incident 2026-08-25; reproduced deterministically
(`env -i` probe → `auth_status: unknown` in <1 s vs success with augmented
PATH), fixed, verified via `/api/quota`.

## A provider that fails to probe must never disappear silently — Active

When a STATUS_PROVIDERS probe yields no CLI error, no section, or no usable
entries, it is now recorded in the collect.log line under `"skipped"` with the
reason (and `AIUD_DEBUG_DUMP=1` dumps raw CLI output to `/tmp/aiud-cli-<id>.out`
plus a child-env check `.envdbg`). Before this, a failing provider just vanished
from the ingest and from every log line — unfixable blind.

The envelope deliberately omits skipped providers while `server.js` (`POST /api/ingest`)
retains the last known `ok`/`partial` entry from `latest.json` (up to 24 h) so
cards keep their last-known state rather than flapping to `not connected`; the
truth lives in `collect.log`.
If a card is stale, the first reflex is `grep skipped collect.log`.

**Why:** the same 2026-08-25 incident was invisible for ~44 h because three
different code paths did `continue` without a trace. And on 2026-10-17,
`@slkiser/opencode-quota@4.8.1`'s 3,000 ms timeout on `claude auth status --json`
intermittently skipped `anthropic`, causing `server.js` to overwrite `latest.json`
without `anthropic` and flash `NOT CONNECTED` on an account whose weekly quota
was simply at 0% until Monday. `collect.mjs` now also queries Anthropic's
`https://api.anthropic.com/api/oauth/usage` directly using the token refreshed
by `claude-token.mjs` (falling back to the CLI with its timeout patched to 15 s).

## The Claude login dies on a timer, and the refresher must say why — Active (2026-11-02)

On 2026-11-02 the Claude card went `NOT CONNECTED` at 15:00 UTC and stayed
that way. Evidence chain: last good probe 14:50:11; the refresher's only
attempt after the stored refresh-token expiry was 14:50:07 (it wakes 30 min
before the 8 h *access* token ends); `~/.claude/.credentials.json` was
rewritten logged-out (empty `accessToken`/`refreshToken`, `expiresAt: 0`) at
15:00:09 by the host Claude Code daemon; `claude auth status` now answers
`loggedIn: false` and the quota CLI `auth_status: unauthenticated`.

`refreshTokenExpiresAt` in the file read 09:45:38 that morning. The Claude Code
2.1.260 binary stamps *login* time + 30 days (`upe=2592000000`) when the token
endpoint sends no `refresh_token_expires_in`, and refresh grants never move
that stamp — so a grant that rotates every 8 h still dies ~30 days after the
last `claude auth login`. A rotation race with the host's long-lived Claude
Code daemons (`~/.claude/remote/srv/... --serve/--bridge`, which refresh the
same file) is the other candidate; the leftover state cannot distinguish them.

What changed so the next one is diagnosable:
- `claude-token.mjs` keeps the endpoint's `error`/`error_description` in
  `~/.claude/.oauth-refresh.json` (`lastFailure`), retries once when the on-disk
  refresh token changed under it (rotation race), and refuses to overwrite a
  token another process just rotated. Network errors return, they no longer throw.
- `collect.mjs` logs `claudeAuth` on the collect line when the refresher did
  anything but confirm `fresh`, and a skipped `anthropic` now names the login
  problem instead of saying "no usable entries in CLI output".

The 30-day cap itself cannot be renewed from the collector. The repair is one
interactive `claude auth login` on khpi5 (run it in tmux, open the printed
`claude.com/cai/oauth/authorize` URL, paste the code back — the redirect is
hosted at `platform.claude.com`, so no SSH tunnel is involved), then the card
recovers on the next 10-minute run. Never copy `~/.claude` credentials between
machines: rotation makes one copy kill the other.

## `reset_at` is optional when parsing CLI status output — Active

`opencode-quota` emits windows like
`live_entry_1: 5h: percent_remaining=100` with no `reset_at=` (or literal
`(none)`). The parser previously required a reset timestamp, dropping the
entire 5-hour window even on successful probes. Parser now treats reset_at as
optional and ignores `(none)`.

## Qwen runs on a dedicated remote-desktop browser profile; collector auto-grabs via CDP — Superseded (2026-09-14; fallback retained off-by-default)

The Bailian console session (real percentage windows) lives in a persistent
Chromium profile inside the **`qwen-browser`** container (see
`docker-compose.yml`): headful Chromium + web desktop, password-protected
(`QWEN_UI_USER`/`QWEN_UI_PASSWORD` in khpi5 stack `.env`, never in the repo)
and published on the LAN (`https://192.168.1.143:3099`) plus tailnet
(`https://100.65.57.85:3099`). The mapping targets the image's HTTPS listener
(container :3001; self-signed cert lives in `data/qwen-browser/ssl/`, so
accept the browser warning) because Selkies' UI refuses plain-HTTP origins.
Login/re-login flow (~1 min):

```
# from any LAN device:  https://192.168.1.143:3099   (or via tailnet https://100.65.57.85:3099)
# accept self-signed cert, then sign into modelstudio.console.alibabacloud.com
```

CDP stays **loopback-only** on khpi5 (host :9333 → relay → Chromium's own
loopback :9222) — DevTools is a remote-control channel for the whole logged-in
profile and must never face a network.

From then on everything is automatic, per collect:

1. `cdp-cookies.mjs` pulls the alibaba/aliyun cookie jar out of the live
   browser over CDP (`Storage.getCookies`). Chromium 111+ hard-binds DevTools
   to its own loopback (`--remote-debugging-address` is ignored), so a socat
   sidecar sharing the container's network namespace relays host :9333 →
   container loopback :9222.
2. The grab is verified against the real usage API (`verifyAliCookie`) before
   use — an unverified grab is discarded silently.
3. Verified grabs are written back into `data/settings.json`, so the 2-hourly
   `keepalive.mjs` always works on the same jar as the browser. The live
   profile is the single source of truth; no split-brain.

If the session dies server-side, the card degrades to key mode — shown as a
"key mode" chip (amber) since 2026-08-30, previously a bland "quota
available" that was easy to miss for days — until the next remote login;
percentages reappear within one collect cycle (≤10 min). No alerts about it
(see Telegram decision below). Full chain verified live 2026-08-30 after a
re-login: console-tab keepalive → CDP grab (78 cookies, compose-network
route) → verifyAliCookie ok → 65% weekly on the card.

**Resilience layers (retained for the off-by-default fallback; containers stopped 2026-09-14):**
- *Inside* the container, `/config/.config/labwc/autostart`
  (repo copy: `collector/qwen-labwc-autostart.sh`) runs **two supervising
  loops**: (1) relaunch — whenever no chromium process is running, clear
  stale profile singleton locks and start one (the stock image autostart
  called `wrapped-chromium` once with all output discarded, so one flaky
  launch left a dead desktop; observed twice on 2026-08-26);
  (2) wedge-kill — chromium running but CDP not answering 4×15 s checks past
  a 90 s cold-start grace means a zombie browser: kill it, loop (1) starts a
  fresh one. A healthy instance is never touched mid-login. Both loops are
  recreate-proof (the volume persists the autostart file). Since 2026-08-30
  they also launch Chromium **directly onto the Bailian console URL** — the
  open SPA tab keeps the Alibaba session alive server-side with its own
  background refreshes. Root cause of the 2026-08-28 silent expiry: after a
  Chromium relaunch the browser sat on a blank tab for ~34 h with nothing
  touching alibabacloud.com, and the server expired the session. (The compose
  `CHROME_CLI` var carries the same URL but is only consumed by the image's
  stock `/defaults/autostart` on a wiped volume — the supervisor owns
  launching on this volume.)
- *Outside*, the */2 cron `qwen-watchdog.sh` backstop force-recreated both
  containers when CDP on :9333 failed twice, 75 s apart. It was removed on
  2026-09-14 with the browser-path retirement (see Cron inventory); the script
  stays in the repo for a deliberate revival of the `qwen` profile.

Ops note: after manual intervention prefer recreate over restart
(`docker compose up -d qwen-browser cdp-relay`); plain `docker restart` can
wedge headful autostart. Chromium launch diagnostics land in
`data/qwen-browser/chrome-launch.log`.

**Superseded history:** before this, cookies were hand-pasted into Settings
when they expired. Before *that*, `alijar.mjs` tried unattended browser
login/refresh/export and was retired 2026-08-26 — unattended login hit the QR
wall, refresh failed its own verification seconds after export passed it on
the same cookies, and the profile/settings split-brain killed sessions
silently. Today's design deliberately keeps a real browser but makes the human
step remote-desktop-simple instead of unattended, and kills split-brain by
reading only from that single live profile. `alijar.mjs`,
`refresh-ali-cookie.mjs`, `refresh-and-export.sh`, `keepalive-and-collect.sh`
and `tg-notify.mjs` remain deleted; git history retains them.

## Qwen percentages come from bailian-cli on the main-account AccessKey — Active (2026-09-14)

The console-session browser pipeline above could not be kept alive beyond
~1-2 weeks, and the card silently degraded to key mode for days (found
2026-09-14: session dead since ~Sep 8; both cookie sources answered
`BailianGateway.Login.NotLogined`). The replacement: the official
`bailian-cli` carries the same personal token-plan usage API the dashboard
already used (`zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage`) and
authenticates via a Bearer console token it **self-refreshes from an
Alibaba Cloud AccessKey** (`GenerateCLIAccessToken`, auto-retry after a
`not logged in` response). No browser session, no periodic login.

Settled details (all verified 2026-09-14):

- **The plan is personal; only the main-account identity can read it.** A RAM
  sub-user authenticates fine (AK token generation OK) but the gateway refuses
  with `BailianGateway.Team.NotAuthorised`, and the personal-plan console has
  no member management to fix that. `AliyunBailianFullAccess` (covers
  `modelstudio` all-actions) does **not** change it — it is a membership
  check, not a policy check. Hence the **main-account (root) AccessKey**
  stored at `data/bailian/config.json` (gitignored, 0600, same handling as
  settings.json). Accepted risk, explicitly chosen by Dave; rotate it by
  deleting/recreating in the RAM console and re-running
  `collector/qwen-openapi-setup.sh`.
- Config quirks: `bl config set` rejects `console_site`/`console_region`
  (file-only fields). The setup script patches the JSON after login:
  `console_site=international`, `console_region=ap-southeast-1` (same gateway
  the cookie source used: `bailian-singapore-cs.alibabacloud.com` /
  `IntlBroadScopeAspnGateway`), `base_url=https://dashscope-intl.aliyuncs.com`
  (drives the OpenAPI host for token refreshes — without it the refresh hits
  the CN host and the minted token is refused), `telemetry=false`.
- Collector source order: (1) token-plan usage API via the console gateway
  (`fetchQwenCli`, direct call on the bailian-cli-maintained token — see the
  2026-09-24 entry below; `BAILIAN_CONFIG_DIR=/data/bailian`) → (2) legacy
  CDP grab → (3) settings cookie → (4) token-plan key probe. The API reports
  percentages **used** as fractions; the collector converts to
  `percentRemaining`.
- **Retired same day**: `qwen-browser` + `cdp-relay` stopped and the
  `*/2 qwen-watchdog` host cron removed — nothing depends on a live console
  session any more. The `qwen` compose profile, CDP grab, keepalive and the
  watchdog script stay in the repo as an off-by-default fallback. The
  2-hourly keepalive verifies the legacy cookie once and exits 0 with
  `skipping cookie keepalive` while the AccessKey config is present, so a
  dead fallback cookie produces one informational log line per run, not an
  error.

## Qwen usage moved to a monthly window; collector calls the gateway directly — Active (2026-09-24)

Between 2026-09-20 (last real weekly alert receipts in `collector-state.json`)
and 2026-09-24, Alibaba changed the personal token-plan usage API
(`zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage`): it now answers with a
**monthly** window (`per1MonthPercentage` / `per1MonthResetTime`, reset
2026-10-21T16:00Z at first observation) instead of 5 h/weekly pairs.
`bailian-cli` 2.0.1 (current on npm) only parses `per5Hour*`/`per1Week*` and
therefore prints `{}` — which silently dropped the card to the coarse key
probe ("quota available", no percentages).

Decision: `fetchQwenCli()` now calls the console gateway **directly** with the
access token bl maintains in `data/bailian/config.json`, and parses every
window the response contains (5 h / weekly / monthly). bl is kept as the
**token refresher**: on an auth-shaped failure the collector runs
`bl usage token-plan` once (side effect: `GenerateCLIAccessToken` from the
stored AccessKey, persisted back to config.json), then retries the direct
call. If a future bl release parses the monthly field, its stdout windows are
used as before. No credential handling changed — same config file, same
main-account AccessKey decision from 2026-09-14.

Wire format (captured from bl 2.0.1, verified 2026-09-24): POST to
`https://bailian-singapore-cs.alibabacloud.com/cli/api.json?action=IntlBroadScopeAspnGateway&product=sfm_bailian&api=<urlencoded api>`
with headers `Accept: */*`, `Authorization: Bearer <console token>` and —
counter-intuitively — `Content-Type: application/x-www-form-urlencoded` with a
form body `params=<urlencoded JSON envelope>&region=ap-southeast-1`. A JSON
body/content-type makes the gateway answer HTTP 200 with a Taobao HTML error
page; do not "fix" the content type. The JSON envelope is
`{Api, V:"1.0", Data:{cornerstoneParam:{protocol:"V2",console:"ONE_CONSOLE",
productCode:"p_efm",switchUserType:3,consoleSite:"BAILIAN_ALIYUN"}}}`; usage
lands at `data.DataV2.data.data`.

Dead ends checked the same day (all answer `200` with empty data for this
account — the monthly usage API above is the only live percentage source):
`bl usage coding-plan`, `bl token-plan list-seats` (`Total: 0`),
`bl token-plan harness-quota` (`items: []`), and the underlying
`token-plan.detail` / `queryTokenPlanEquityInfo` gateway calls.

Verification after deploy: `/api/quota` →
`alibaba-coding-plan` = `This month 92% remaining, reset 2026-10-21T16:00Z,
note "token-plan usage via AccessKey (direct gateway)"` (2026-09-24T06:59Z
collect; the card note now names the monthly window and adds a used row —
see the 2026-10-23 entry). The percentage moves with real usage — it fell
94.7 → 92 within an hour of agent traffic on the plan.

Auto-refresh fix (2026-09-25): When the console token expired, the gateway
returned `{code: "200", data: {success: false, errorCode: "BailianGateway.Login.NotLogined"}}`.
`blUsageDirect()` previously fell back to `json.code` ("200") instead of
`data.errorCode`, causing `fetchQwenCli` to skip the `runBlTokenPlan()` refresh
attempt. `blUsageDirect` now surfaces `data.errorCode` / `data.errorMsg` and
`fetchQwenCli` unconditionally retries on attempt 0 so the token
auto-refreshes seamlessly from the AccessKey without requiring manual intervention.


## google-agy probe removed — Active (2026-08-30)

The `google-agy` (Antigravity CLI / AI Studio) probe was probed but skipped
every cycle since it was added: no AGY account exists on khpi5
(`auth_state: missing`), the companion `@anthonyhaussman/opencode-agy-auth`
was never installed, and Dave has no AI Studio subscription. Removed from
`STATUS_PROVIDERS` and the dashboard card meta. Do not re-add unless an AGY
credential actually appears in `auth.json`.

## Gemini plan windows come from the Antigravity probe — Active (2026-08-30)

Dave has a **Gemini AI subscription, not API tokens**. The whole plan's quota
windows (at the time: G3Pro, G3Flash, Claude, G3Image, GPTOSS models — each its
own 5-hour allowance; see the 2026-10-23 entry for the current Antigravity set)
are returned by the `google-antigravity` probe, driven by
the `googleModels` key in `~/.config/opencode/opencode-quota/quota-toast.json`,
authenticated with the existing Antigravity OAuth (no extra login).

- `googleModels` valid ids: G4ARGON, G3PRO, G3FLASH, CLAUDE, G3IMAGE, GPTOSS (`G4ARGON` pre-wired for `gemini-4-argon*` / `gemini-4-*`; the collector drops GPTOSS from the card and alerts as of 2026-10-23).
- The quota CLI hard-caps status output at 2 live entries
  (`STATUS_LIVE_ENTRY_LIMIT` in quota-status.js — not configurable, and
  `--json` lacks entries entirely), so more than 2 models silently drop
  rows. The collector Dockerfile patches the cap to 12 with a **loud-fail
  guard**: if an upstream upgrade renames the constant, the image build
  fails rather than silently losing windows.
- **2026-10-17 model-key update & v5 warning:** On 2026-10-06 at 13:30 UTC,
  Google's `v1internal:fetchAvailableModels` upgraded the Antigravity Claude
  models from `claude-*-4-5`/`4-6` to `claude-opus-5-5-{high,medium,low}` and
  `claude-sonnet-5-5-{high,medium,low}`, renamed `gemini-3-pro-image` to
  `gemini-3.1-flash-image`, and added `gemini-3.6-flash-{high,medium,low}` and
  `gemini-3.8-flash-tiered`. `collector/Dockerfile` patches `GOOGLE_MODEL_KEYS`
  in `@slkiser/opencode-quota@4.8.1` (`dist/lib/types.js`) with a loud-fail
  guard so `Claude` and `G3Image` remain visible. **Do not upgrade
  `@slkiser/opencode-quota` to `5.x`** without replacing the CLI probe:
  upstream `5.0.3` deleted `google.js` (`google-antigravity`) and `googleModels`
  entirely.
- `google-gemini-cli` was briefly enabled via the `opencode-gemini-auth`
  plugin (2026-08-30, same day) then **reverted** once the antigravity route
  was proven to return the same plan data with credentials already on the
  host. Plugin unregistered, companion package removed. The plugin's README
  also warns Google deems third-party Gemini-CLI OAuth policy-violating —
  moot now, but a reason not to revive it casually.

Gotcha that sparked this: the antigravity card used to show only the Claude
window because `googleModels` defaulted to `["CLAUDE"]` — looked like "no
Gemini data" when it was really "no Gemini models requested".

## Google's constant 100% is an unmetered-account placeholder — Active (2026-09-21)

The Gemini card read 100% on every model, every cycle, forever (500 consecutive
samples 2026-09-18→21, and the one non-100% blip was a server-stamped rate-limit
reset). That is not a working allowance: Google's quota buckets
(`quotaInfo.remainingFraction`, reached through the CLI's `google-antigravity`
probe) return a constant `1` for accounts it does not meter, and stamp **all 27
models** with the same `resetTime` = request time + 5 h. Proof on this host:
`v1internal:fetchAvailableModels` and `v1internal:retrieveUserQuota` both return
`remainingFraction: 1` for every bucket, and `v1internal:loadCodeAssist` answers
`currentTier.id: "free-tier"` with a "Upgrade to get 1,500 model requests per day
… with Google AI Pro" offer — the Antigravity credential on khpi5
(`thedavidmagnus@gmail.com`, project `rising-fact-…`) is not on a paid plan, so
Google publishes no windows for it. The inference drawn here at the time — that
the plan must live on a *different* Google account — was **wrong**; see the
2026-09-22 entry below, which supersedes it.

**Decision: the collector never publishes a report matching that signature.**
`isConstantAntigravityReport()` (`collector/quota-parsers.mjs`) requires the
whole placeholder pattern — every window exactly 100%, one shared reset, reset
inside the rolling 5-hour band — and `main()` then publishes an explicit provider
error naming the plan instead (`collector/google-plan.mjs` refreshes the account
token with the plugin companion's public OAuth client and reads
`loadCodeAssist`; nothing secret is written or logged, and any probe failure
falls back to the generic wording). The placeholder rows are dropped rather than
shown, so the header figure, sparkline and allowance alerts stop being driven by
noise; a real window — or a genuine 0%/server-reset rate-limit event — never
matches the pattern and the card resumes normal reporting by itself.

- Do not "fix" the card by inventing numbers from local request counts: the
  limits are unknowable on an unmetered account, and the rule above §6 (no
  fabricated percentages) still applies.
- ~~Real numbers return when the Antigravity login is the account holding the
  plan~~ — disproven 2026-09-22: this account *is* the plan account, and
  re-authenticating it changed nothing. Re-check the tier with the probe
  (`collector/google-plan.mjs`), never by looking at the card.

## Google's free-tier answer is a server-side entitlement desync, not a wrong login — Active (2026-09-22)

Dave's Google subscriptions page shows **Google AI Pro active on
`thedavidmagnus@gmail.com`** — the very account the khpi5 Antigravity credential
uses. So the 2026-09-21 "plan must be on another account" reading was wrong, and
the card text derived from it pointed at a fix that does not exist. Evidence
gathered before reversing it:

- **The card really was metered until mid-September.** `data/collector-state.json`
  still holds the staged alert receipt `google-antigravity / agy-g3pro`, 15 %
  stage sent **2026-09-13T16:20Z**, and an earlier `agy-claude` receipt on
  2026-09-03. Percentages
  that low cannot come from the placeholder.
- **Nothing here changed in that window.** The quota CLI is lockfile-pinned at
  `@slkiser/opencode-quota` 4.8.1 (`npm ci`; the lock is untouched since 2026-08-30),
  the companion plugin is 1.6.0 with its cache dir dated 2026-08-16, and the one
  stored credential has been untouched since **2026-08-16** with
  `rateLimitResetTimes: {}` — so the September readings were genuine `quotaInfo`,
  not a server-stamped rate-limit override.
- **Google's entitlement API now refuses the plan.** `v1internal:loadCodeAssist`
  answers `currentTier.id: "free-tier"` (name "Antigravity") with
  `allowedTiers: [free-tier, standard-tier]` — `g1-pro-tier` is not even offered —
  while still naming `paidTier.id: "g1-pro-tier"`. Identical on prod
  `cloudcode-pa.googleapis.com` and on the `daily-cloudcode-pa` sandbox host.
- **Client identity is not the gate.** User-Agents `antigravity/1.11.9` (the CLI's
  hardcode), `1.18.3` (the plugin's) and the installed desktop build `2.15.1` all
  return the same flat `remainingFraction: 1` across every bucket (only the model
  catalogue grows, 27 → 33 entries). A `GeminiCLI/1.0.0` UA gets **HTTP 403**: this
  credential's scopes do not cover the Gemini CLI quota family.
- **The official client fails the same way.** The desktop Antigravity language
  server (v2.15.1, session 2026-09-21) logs
  `[AuthProvider] SetUserTier called with userTier: "", tierDisplayName: ""` — no
  tier at all, straight off its own `loadCodeAssist` call. This is the documented
  "paid AI Pro stuck on free tier / quota misalignment" family on
  discuss.ai.google.dev (threads 2026-07-15 and 2026-09-09).
- **Re-authentication does not repair it.** Re-running the plugin's account flow on
  khpi5 (Add account → same address) left `currentTier: free-tier`, allowed tiers
  unchanged, and all 33 buckets at 1.0 (it also appended a duplicate account row
  for the same address). The onboarding/entitlement call the login makes is the
  client's only lever, and it is not enough here.

**Decision: the card states the verified diagnosis and sends the user to Google.**
`antigravityPlaceholderMessage()` names the tier contradiction and says plainly
that re-adding the account changed nothing (with the date), pointing at Antigravity
Help → Send Feedback / discuss.ai.google.dev instead of a login that cannot help.
The placeholder-suppression rule from 2026-09-21 is unchanged and still correct —
it is the *cause* attribution that moved. Nothing local can restore the numbers;
when Google re-links the subscription the real buckets reappear and the card heals
itself, which `isConstantAntigravityReport()` will detect automatically.

- Verify with the probe (`node -e` against `loadCodeAssist` via
  `probeGooglePlan()`), never by eyeballing the card.
- Re-verified 2026-09-24: `loadCodeAssist` still answers `free-tier` +
  `paidTier: g1-pro-tier` + upgrade offer on the stored credential, identical
  across client UA variants (`antigravity/1.11.9`, `2.0.6 darwin/linux`, no
  UA, apiClient header) — the desync persists; nothing local changed.
- Do not re-litigate "wrong account" or "wrong project" without fresh evidence: the
  subscription page names this address, both project ids (`rising-fact-…` and
  Google's own `aicode-consumers`) answer free-tier, and the desktop app agrees.

## Gemini card shows live quota even if 100% full — Active (2026-09-25)

The previous decision to drop 100% reports as "unmetered placeholders" caused
the Gemini card to render as a red error/dead tile on the homelab dashboard even
though Dave has an active Google AI Pro subscription and Gemini is fully functional
in real life. The collector now publishes the live quota report (`status: "ok"`)
from `opencode-quota` with all four models (G3Pro, G3Flash, Claude, GPT-OSS) at 100%,
annotated with "Google AI Pro · live quota", so the dashboard card renders live
and healthy. (The model set has since changed: GPT-OSS was removed from the
card on 2026-10-23 — see below.)

## Antigravity card drops GPT-OSS; G4Argon is shown as "hidden by Google" while the quota API answers free-tier — Superseded (2026-10-30; see the quota-summary entry below)

Dave asked for the Antigravity card to show Claude, G3Flash and G4Argon and to
stop showing GPT-OSS. `filterAntigravityDisplayEntries()` drops GPT-OSS at the
display boundary (matching both `GPT-OSS` and `GPTOSS` spellings), and
`agy-gptoss` is no longer a durable rollover window, so GPT-OSS never reaches
the card or the alert code even though the host `googleModels` config still
lists `GPTOSS`.

G4Argon (Gemini 4 Argon, launched in Antigravity on 2026-10-13 for Google AI
Pro/Ultra subscribers): **Dave has the plan and uses G4Argon on the Antigravity
desktop — he used it on 2026-10-23, the same day he is "out of usage".** But the
quota API he is probed through still hides it:

- `v1internal:fetchAvailableModels` returns 23-26 models with **no
  `gemini-4-argon` and no `gemini-4-*` key** (User-Agents `1.11.9`, `1.18.3`,
  `2.15.1` across linux/darwin/windows all give the same list).
- `loadCodeAssist` answers `currentTier: "free-tier"` while naming
  `paidTier: "g1-pro-tier"`, and the desktop `language_server.log` on 2026-10-23
  logs `SetUserTier called with userTier: ""` — the auth layer sees no tier.
- Every project (`rising-fact-p41fc`, `integrated-paratext-srkws`,
  `aicode-consumers`) answers the same free-tier / no-argon shape.

So the correct statement is **not** "the account has no Argon" (it does — Dave
uses it) and **not** "Argon is not offered" (Google offers it). The accurate,
honest label is that **Google's quota API hides the model for this credential**
(the 2026-09-22 entitlement desync, most plausibly surfacing once the paid
bucket is exhausted). The card shows one `G4Argon` value row —
`hidden by Google (free-tier)`, amber, `degraded: true` — with a note naming the
desync and that the desktop app still offers it. Do **not** invent a percentage
and do **not** relabel it "not offered" (that was wrong and Dave corrected it).
When Google's API lists `gemini-4-argon*` again (host config already has
`G4ARGON`), `opencode-quota` returns it and the real percentage replaces this row.

## G4Argon usage comes from the Antigravity quota-summary endpoint — Superseded (2026-10-30; endpoint moved 2026-11-24)

> **Superseded 2026-11-24:** the summary endpoint stopped returning the Argon
> group; the model catalogue now reports `gemini-4-argon-*` on the shared 5 h
> bucket. See "Gemini 4 Argon moved onto the shared 5 h bucket" below. The
> UA/host evidence in this entry is retained as history.

The 2026-10-23 "hidden by Google" conclusion was an endpoint/User-Agent gap,
not an entitlement proof. Verified live from khpi5 on 2026-10-30:

- `POST https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary`
  with `Authorization: Bearer <Antigravity token>`,
  `User-Agent: antigravity/cli/1.4.7 darwin/amd64`, header
  `x-activity-request-id: <uuid>` and body `{"project":"<project>"}` returns
  `groups`: `Gemini Models` (weekly 35.4% left, 5h 100%),
  `Claude and GPT models` (weekly 0%, 5h 19.3% disabled) and
  **`Gemini 4 Argon`** (weekly 7.7% left, reset 2026-11-01T07:06:50Z).
- The old UA `antigravity/1.11.9 linux/x64` returns only the Claude/GPT group;
  `fetchAvailableModels` has no `gemini-4-argon*` key and
  `retrieveUserQuota` returns only `buckets` with no Argon. That is why the
  pinned `opencode-quota` 4.8.1 never exposed Argon — the data was not missing
  from the account.
- `collector/google-plan.mjs` now calls the summary endpoint after refreshing
  the Antigravity token and returns `argon`; `collect.mjs` publishes it as a
  normal `G4Argon` percent row (`window: agy-g4argon`) when the CLI did not
  provide one. `windowDurationHours()` treats `agy-g4argon` as weekly so it is
  eligible for rollover warnings. The fallback row says `not reported by
  Google` (not "hidden"/"not offered") and must not be read as proof the model
  is absent.
- `loadCodeAssist` still answers `currentTier: free-tier` with
  `paidTier: g1-pro-tier`; that remains a separate tier readback. Do not use
  it to suppress the real Argon bucket, and do not revert the summary call to
  the old UA.

## Antigravity quota comes from the daily host; production serves stale buckets — Active (2026-11-08)

Dave: "why is this showing this, but the dashboard is way wrong?" The
Antigravity "View Usage" panel read Gemini 99% weekly / 97% 5h and G4Argon 90%
weekly (reset 15 Nov); the dashboard read 100% / 100% / 1% (reset 9 Nov).
Same account, same project, same `antigravity/cli/1.4.7` UA, both Google
hosts queried side by side from khpi5 — the daily host is the one the desktop
client reads, and production is stale:

| bucket | `cloudcode-pa` (production) | `daily-cloudcode-pa` | desktop panel |
|---|---|---|---|
| `gemini-weekly` | 100%, reset 19:50Z | 98.4%, reset 19:09Z | 99%, 15 Nov |
| `gemini-5h` | 100%, reset 00:50Z | 96.8%, reset 00:09Z | 97%, 4h 27m |
| `3p-weekly` | 0%, reset 12 Nov | 0%, reset 12 Nov | 0%, 3d 11h |
| `gemini-argon-wtu-weekly` | 0.84%, reset 9 Nov 17:57Z | 85%, reset 15 Nov 18:57Z | 90%, 6d 23h |

Production's Gemini per-model `quotaInfo` is pinned at 1.0 (the known
placeholder shape) while daily tracks the panel, so this is not a model/plan
difference. Fix: `google-plan.mjs` queries `daily-cloudcode-pa...` first for
`retrieveUserQuotaSummary` (production remains fallback), and the Dockerfile
patches the pinned CLI's `GOOGLE_QUOTA_API_URL` in `google.js` to the daily
host so G3Flash/G3Image stop reading the frozen snapshot. The Argon group is
still UA-gated (`antigravity/cli/...`), so the summary fallback stays. Do not
revert to production because it looks canonical — re-check against a fresh
desktop panel reading first.

## Antigravity card publishes the plan-level weekly buckets — Active (2026-11-12)

The quota-summary call added for Argon (2026-10-30) also returns the durable
plan allowances, but only the Argon bucket was read. On 2026-11-12 the live
summary read:

| bucket | remaining | reset |
|---|---|---|
| `gemini-weekly` | 74.4% | 15 Nov 19:09:05Z |
| `gemini-5h` | 100% | sample time + 5 h |
| `3p-weekly` | 100% | 19 Nov 07:21:22Z |
| `3p-5h` | 100% | sample time + 5 h |
| `gemini-argon-wtu-weekly` | 13.3% | 15 Nov 18:57:30Z |

The per-model rows from `fetchAvailableModels` only carry the 5 h buckets, so
the card showed G3Flash/G3Image/Claude at 100% and Argon at 13% while the real
Gemini weekly allowance was 74.4%. That only looked harmless because Argon was
the lowest row; after Argon resets the card could read 100% with a weekly bucket
mostly used.

**Decision:** `antigravityQuotaSummaryWeekly()` publishes `gemini-weekly` and
`3p-weekly` as `Gemini weekly` / `Claude/GPT weekly` rows. The Gemini 5 h bucket
stays represented by the existing per-model rows and is not duplicated; since
2026-11-24 `antigravityQuotaSummaryFiveHour()` publishes the Claude/GPT group's
5 h bucket as `Claude/GPT 5h` (`agy-3p-5h`), because that family has no
per-model row any more. Gemini weekly
participates in the hero and alerts; the Claude/GPT rows stay out of both under
the existing 2026-09-05 Claude/GPT rule. The daily host is still the source
(2026-11-08) and the constant-full annotation is still computed before the
weekly rows are appended.

(2026-11-24, same day, twice: a first pass stopped publishing weekly buckets
with **no** `resetTime` because `3p-weekly` read exactly 100% with no reset
while the per-model Claude row read 49%. That was withdrawn the same day: the
Antigravity app's View Usage panel showed "Claude and GPT models — Weekly
limit 100% left" with no reset line, i.e. the summary was right and the
per-model Claude row was the odd one out. A reset-less bucket is an **unused
window**, a real reading; publish it as is. See the Claude/GPT entry below.)

The per-model 5 h and OpenCode Go rolling windows are provider-stamped
`reset = sample time + 5 h` while unused. The dashboard now labels those
`rolling` instead of showing a fixed clock time; the few-second drift between a
collect and a probe is expected and is not an accuracy bug. Do not shorten the
10-minute cadence to chase it.

## Antigravity model labels follow the current Google catalogue — Active (2026-11-12)

Google renamed the Antigravity offerings again on 2026-11-12. The live
`v1internal:fetchAvailableModels` catalogue (daily host, `antigravity/cli/1.4.7`
UA) now lists:

- **Gemini 4 Hydrogen** (`gemini-4-hydrogen-{high,medium,low,xhigh}`) — new,
  shares the Gemini 5 h bucket with Flash (83% left at the time), no separate
  allowance.
- **Gemini 4 Carbon** (`gemini-4-carbon-disabled`) — listed but disabled, no
  `quotaInfo`; never publish a row for it. (Superseded 2026-11-24: Google
  enabled Carbon — a live shared 5 h `quotaInfo`, tag "New", listed in the
  account's model picker — and Dave asked for the row. See "Gemini 4 Carbon is
  on the card" below.)
- **Gemini 3 Pro** — gone from the catalogue; the old `G3Pro` slot has nothing
  to report and is simply absent.
- **Gemini 4 Argon** — now also present in `fetchAvailableModels` (13.3%
  weekly), but the pinned CLI still misses it because it sends the older
  `antigravity/1.11.9` UA; the quota-summary fallback stays.

**Decision:** the card names what Google currently offers, without changing
the stable window ids (history and alert dedupe keep working):

- `G3Flash` renders as **Gemini Flash**, `G3Image` as **Gemini Image**
  (`renameAntigravityDisplayEntries`); the host config may still say
  `G3FLASH`/`G3IMAGE`.
- `google-plan.mjs` reads the model catalogue from the **daily host first**
  (`FETCH_MODELS_URLS`, same reason as the 2026-11-08 summary decision) and
  publishes `G4HYDROGEN` as **Gemini Hydrogen** from that model's own
  `quotaInfo` (`antigravityHydrogenEntry`). The pinned CLI cannot see Hydrogen
  because of its UA, so this is a collector-side probe.
- Hydrogen is a Gemini model on the shared 5 h bucket, not a new allowance:
  its row repeats the Gemini 5 h percentage and stays in the threshold-alert
  pool like Flash/Image (one tightest-window alert per provider).
- Carbon is deliberately not shown; an absent Hydrogen row means the daily
  catalogue did not report it, never that the model is withdrawn.

## Dashboard order and the Gemini hero model — Active (2026-11-12)

Dave asked for the Gemini card to sit with the other AI subscription cards
(swap with Z.ai) and for **Gemini Hydrogen** to be the card's default/hero
model so it is the number he sees first; Argon stays visible as one of the
mini bar rows. `PRIMARY` now orders Radeon Cloud, Claude, ChatGPT, Gemini,
OpenCode Go, Z.ai, Qwen. `antigravityHeroEntry()` prefers `agy-g4hydrogen` and
falls back to the previous lowest-Gemini binding when Hydrogen is absent.

The card's low-allowance state, page title and "Usable" chip still use
`antigravityBindingEntry` (the tightest Gemini window), so a low Argon bar
keeps its warning even while the Hydrogen hero reads healthy. Alerts are
unchanged (tightest window per provider).

## Antigravity tracks Gemini 4 Neon and leads the Gemini card with it — Active (2026-11-18)

On 2026-11-18 the daily `v1internal:fetchAvailableModels` catalogue and
`Gemini Models` summary group (`Gemini 4 Neon, Gemini 4 Hydrogen, Gemini 3.8 Flash`)
added **Gemini 4 Neon** (`gemini-4-neon-{high,medium,low,xhigh}`). Like
Hydrogen, it shares the Gemini 5 h bucket and is hidden from the pinned
`opencode-quota@4.8.1` CLI's older UA (`antigravity/1.11.9`); **Gemini 4 Carbon**
(`gemini-4-carbon-disabled`) remains disabled with `quotaInfo: null`.

- `google-plan.mjs` reads `antigravityNeonEntry()` (`agy-g4neon`, **Gemini Neon**)
  from the daily `fetchAvailableModels` response alongside `antigravityHydrogenEntry()`.
- `collector/Dockerfile` and `quota-parsers.mjs` also prepend the discrete
  `gemini-3.8-flash-{high,medium,low}` keys ahead of `gemini-3.8-flash-tiered` so
  the Flash row resolves cleanly through future catalogue trims.
- `antigravityHeroEntry()` now prefers `agy-g4neon` first, falling back to
  `agy-g4hydrogen` and then the tightest Gemini window; `agy-g4neon` is a
  5 h rolling bucket (excluded from rollover alerts, kept in threshold alerts).
  `google-antigravity` keeps all models (including the hero `Gemini Neon`) in
  its ordered mini model list so scanning the rows never looks like Neon is
  missing.

## Gemini 4 Argon moved onto the shared 5 h bucket — Active (2026-11-24)

Live check on 2026-11-24 (daily host, `antigravity/cli/1.4.7` UA): the quota
summary returns only `Gemini Models` and `Claude and GPT models` — the
`Gemini 4 Argon` group is gone — while `fetchAvailableModels` lists
`gemini-4-argon-{high,medium,low}` with the **same** `quotaInfo` as Flash, Neon
and Hydrogen (78-81% left, reset = sample time + 5 h). Argon is therefore
metered on the shared Gemini 5 h bucket now, not a separate weekly allowance.

**Decision:** `antigravityArgonEntry()` reads the catalogue's
`gemini-4-argon-*` bucket when the summary has no Argon group, and publishes it
as `G4Argon` with window `agy-g4argon-5h` (short/rolling, never a rollover
alert). The summary's weekly `agy-g4argon` still wins if Google restores it.
The `not reported by Google` degraded row is now only used when **neither**
endpoint reports Argon, and its note says so.

Verified after deploy (2026-11-24T20:03Z collect): card shows `G4Argon 78%`
(reset 21:00:58Z) with the note "G4Argon from Google's model catalogue", and
all seven providers `ok`. The Telegram bot treats `agy-g4argon-5h` as a shared
5 h bucket (no durable-headroom boost, no duplicate `/resets` line, collapsed
into the board's single "Gemini 5h (shared)" bar).

**Google's own current model list.** The daily summary's `Gemini Models` group
carries `description: "Models within this group: Gemini 4 Neon, Gemini 4
Carbon, Gemini 4 Argon, Gemini 4 Hydrogen, Gemini 3.8 Flash"`, and the Claude
group names `Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B`. That sentence
is the simplest check of whether the card's model set is still current — read
it before adding or trusting a per-model probe.

Also on the same catalogue check: **Gemini 4 Carbon** now reports a live
shared 5 h `quotaInfo` (it is no longer `-disabled`) and is named in that
sentence, so the 2026-11-12 "disabled" premise for hiding it is gone — it is on
the card since the same day (entry below). The pinned CLI still cannot see
Argon/Neon/Hydrogen/Carbon because of its older UA (18 models versus 37 on the
same host), so the collector-side catalogue probe remains the source for those
rows.

## Gemini 4 Carbon is on the card — Active (2026-11-24)

Google enabled Carbon for this account on 2026-11-24: `gemini-4-carbon-{high,
medium,low}` carry the shared Gemini 5 h `quotaInfo` and `tagTitle: "New"`
("For your hardest, long-horizon tasks"), and the catalogue's
`agentModelSorts` → "Recommended" group lists Carbon third (Neon, Carbon,
Argon, Hydrogen, 3.8 Flash, Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B)
— the same order as the app's model picker. Dave confirmed the row the same
day ("yes add carbon").

**Decision:** `antigravityCarbonEntry()` publishes it as **Gemini Carbon**
(`agy-g4carbon`) beside Neon and Hydrogen: short/rolling, in the
threshold-alert pool under the shared `agy-gemini-5h` alert window, never a
rollover window. It shares the Gemini 5 h bucket, so its row repeats that
percentage — it documents that the model is offered, not a separate allowance.

## Claude/GPT rows come from the quota summary, not the per-model Claude quotaInfo — Active (2026-11-24)

The card used to show one `Claude` row from the pinned CLI's per-model
`quotaInfo`. That value is not a live allowance:

- It sat near 50% for a month regardless of use — 0.4999584 with a 22 Oct
  2026 reset in the `quota-parsers.test.mjs` fixture, 0.4936336 with a 30 Nov
  reset on 2026-11-24 — while the summary's Claude/GPT group went to 0%
  (panel, 2026-11-08) and back to 100%.
- In `history.jsonl` (15–24 Nov) `agy-claude` read 100% for all of 18–23 Nov,
  agreeing with `agy-3p-weekly`, then dropped to 49% on 24 Nov while the
  summary stayed at 100%.
- The Antigravity app's View Usage panel (Dave's screenshot, 2026-11-24 about
  20:23Z) showed **Claude and GPT models — Weekly limit 100% left, 5h limit
  100% left** with no reset line, and **Gemini Models — 93% weekly (6d 11h),
  78% 5h (37m)** — identical to the summary.

**Decision:** the summary's group buckets are the authority for the card,
because they are what the app shows. When the probe returned the Claude/GPT
group, `collect.mjs` drops the CLI's `agy-claude` row and publishes
`Claude/GPT weekly` (`agy-3p-weekly`) and `Claude/GPT 5h` (`agy-3p-5h`) from
the summary; the per-model row stays only as a fallback for a run in which the
summary did not answer. A bucket with no `resetTime` is an unused window and is
published without a reset (the page shows "no active window" for a weekly one,
"rolling" for a 5 h one). `history.jsonl` keeps `agy-3p-weekly` (since 15 Nov)
and starts `agy-3p-5h`; `agy-claude` stops accruing.

**Rule going forward:** when two Google endpoints disagree for this account,
read the desktop View Usage panel before choosing — it is the client Dave
actually sees (the same arbiter as 2026-11-08). An earlier pass the same day
chose the other way on the shape of the bucket alone, and was wrong.

## The catalogue also says which models are offered, and for how long — Active (2026-11-24)

`fetchAvailableModels` (daily host, `antigravity/cli/1.4.7` UA) carries more
than `quotaInfo`. These are the fields to reach for when the model set is in
doubt:

- `agentModelSorts[].groups[].modelIds` — the app's model picker list (the
  `Recommended` group), in picker order.
- `defaultAgentModelId` — `gemini-4-neon-high` for this account, which matches
  the card's Neon hero.
- `tagTitle` / `tagDescription` per model — lifecycle as the app badges it:
  Carbon, Hydrogen and Claude Opus 5.5 "New" (API); Neon and Claude Sonnet 5.5
  "New" (app); **Gemini 4 Argon "Leaving Soon — The original Gemini 4 model
  for advanced workflows. Leaving on Nov 30."**; GPT-OSS 120B "Notice —
  GPT-OSS will be removed from Antigravity on November 30, 2026." The app's
  picker also badges Gemini 3.8 Flash "Leaving Soon" (the `-tiered` catalogue
  key carries no tag; the named keys were not inspected).
- `imageGenerationModelIds` — `gemini-3.1-flash-image`: the card's "Gemini
  Image" row is the image-generation model, which is why it is not in the chat
  picker. Keep it.

Nothing on the card shows the lifecycle tags yet. The Argon and 3.8 Flash rows
will disappear by themselves once Google removes those models; do not invent a
row for them after that.

## Account usage and the Antigravity picker — Active (2026-12-12)

The daily summary and picker agree on Neon, Carbon and Hydrogen. The picker
also offers Claude Opus 5.5 and Sonnet 5.5. The image list names Nano Banana 3
and Gemini 3.1 Flash Image. Argon is absent and Flash chat aliases remain only
in the raw model map. This supersedes the Argon warning and fixed model list.
Use picker IDs and image IDs, collapsing reasoning variants by model. A valid
daily response is authoritative even when an old model has disappeared.

At weekly exhaustion the summary reports zero and disables the 5 h bucket.
Model quotaInfo can then contain only the weekly reset. Keep these models as
“Weekly cap” value rows when the timestamps match. Use the weekly percentage
and reset for the card and alerts. Preserve matching legacy 5 h exhaustion
receipts for the same reset. The bot groups shared resets without requiring
a Flash row. Headroom recommendations use the tightest applicable window
and skip the separate Claude/GPT group.

The Codex usage endpoint returns plan_type and model_usage, which the pinned
CLI omits. Read these directly as text alongside the actual rate-limit windows.
Credentials and refresh logic are unchanged. Keep CLI fallback for unsupported
window shapes or failed probes. Qwen reports monthly credits used and total.
Claude's all-products weekly cap can block an unused session. AMD uses idle
for available models in the gateway load feed.

## Collector dependencies and quota CLI compatibility — Active (2026-12-12)

Pin `@slkiser/opencode-quota` at 4.8.1 for its Google fallback and guarded
Dockerfile patches. The collector now uses `ws` 8.23.2 or later in the 8.x
line. npm overrides update the pinned OpenCode, Babel and Solid dependencies
that caused the 27 audit findings. Keep the lockfile in sync with package.json.

The Babel module resolver expects a default export from glob 9. Its glob 14
override needs the CommonJS namespace instead. The collector image adapts
that import and exercises a wildcard root during the build. This compatibility
step applies to Docker builds. The dashboard runs only the status CLI.
Revisit the override and guard together when the upstream resolver changes.

Verified a normal `npm ci`, zero findings in `npm audit` inside the deployed
collector, and successful live status probes for Google, OpenAI and Anthropic.
The audit covers the collector's npm dependency tree. Globally installed CLIs
and operating system packages are outside this check.

## OpenCode Go API key is updatable from Web UI Settings and mirrored to `auth.json` by hash — Active (2026-11-18)

OpenCode Go keys expire periodically (returning `401 Unauthorized` / `AuthError`),
and requiring SSH + `opencode auth login -p opencode-go` on khpi5 created friction
just to swap an API key.

- `server.js` accepts `opencodeGoApiKey` in `POST /api/settings` (persisted in
  `data/settings.json` with mode `0600`, masked in `GET /api/settings` and API
  responses, never logged), writes `data/collect.trigger` immediately, and adds
  `POST /api/opencode-go-test` to verify the saved key live against
  `https://opencode.ai/zen/go/v1/usage`.
- `collector/opencode-go-key.mjs` mirrors `settings.opencodeGoApiKey` into
  `~/.local/share/opencode/auth.json` (`"opencode-go": { type: "api", key }`)
  atomically (`0600`, re-reading `auth.json` fresh so OAuth rotations are not
  clobbered) **once per SHA-256 hash** (`state.syncedOpenCodeGoKeyHash` — never
  storing the plaintext key in state). Once a hash is synced, a newer interactive
  `opencode auth login -p opencode-go` in `auth.json` still wins without
  split-brain until Settings saves a different key.

## OpenCode Go hero reads 0% when any window is capped — Active (2026-10-23)

Dave: "i have no allowance left, why is it saying 10%". OpenCode Go reports
three windows; the monthly cap is `rate-limited` (100% used → 0% remaining,
`limited: true`) while the weekly row still shows 10% remaining. The weekly 10%
is technically real but **unusable** — requests fail until the monthly cap
resets — so showing it as a normal green row read as "you still have 10%".

Fix: when a provider flags any window `limited`, the card hero prefers that
capped row (so the number is 0%, "no allowance"), and the other windows render
dimmed with a `· capped` tag and a tooltip "unusable until the capped window
resets". The `limited`/`capped` state is provider-driven (`limited: true` from
the collector), not a Gemini special case. This does not change what opencode.ai
reports — it changes what the dashboard leads with, to match the user's real
experience of "no allowance".

## Qwen card states its single monthly window's used percentage — Active (2026-10-23)

The token-plan usage API returns only `per1MonthPercentage` and
`per1MonthResetTime` for this account. Raw response on 2026-10-23:
`per1MonthPercentage: 0`, reset `2026-11-21T16:00Z`. The card shows the
remaining hero (100%) plus a `Used this month 0%` value row and the note
"Monthly token plan · Alibaba reports one monthly window". A full 100% bar is
a real 0%-used reading, not a placeholder; no 5 h/weekly windows exist to show
and none are invented. `qwenEntriesFromUsage()` still parses any 5 h/weekly/
monthly windows if Alibaba restores them.

## Z.ai limit rows are keyed by `unit`, not by the `type` name — Active (2026-09-21)

The Z.ai card went to `Z.ai API error: no usable windows` because the API now
answers `{"type":"CREDIT_LIMIT","unit":3,…}` / `unit: 6` on the credit plans and
the parser matched `type === "TOKENS_LIMIT"` literally. Rows are keyed by `unit`
(3 = rolling 5 hours, 6 = weekly; `TIME_LIMIT` = MCP tools), so
`zaiLimitWindow()` maps on the unit and accepts any `*_LIMIT` type: a further
plan rename cannot blank the card again. Live shape also dropped the MCP row
(`level: "lite"` publishes 5 h + weekly only), so any readable window is a live
`ok` card — the note names the windows actually present instead of downgrading
the provider to `partial`. `zaiRemainingPercent()` prefers the exact
`remaining`/`usage` numbers over `percentage`, which is the share **used** floored
to a whole percent (live row: 1960/2000 = 98% left while `percentage` says "1").

## Z.ai billing renewal comes from the subscription API — Active (2026-10-23)

The card could not answer "when does the plan renew?" — the quota endpoint
publishes only the 5-hour and weekly allowance windows, and `unit` 3/6 says
nothing about billing. The console endpoint
`GET https://api.z.ai/api/biz/subscription/list` answers to the same
coding-plan API key with the purchased subscription (`status`, `productName`,
`nextRenewTime`, `billingCycle`, `autoRenew`). `fetchZai()` reads it in the
same pass and publishes a `Billing renewal` value row (`22 Sep 2027 · annual`);
if that second call fails the row is omitted but a live quota card is never
downgraded.

Live check 2026-10-23: Dave's GLM Coding Lite is **annual**
(`billingCycle: "annually"`, `nextRenewTime: "2027-09-22"`, `autoRenew: 1`),
while usage stays 5-hour + weekly. There is no monthly quota reset to draw:
show the weekly usage reset and the annual billing renewal, and never invent
a monthly window. The card hero tie-break now prefers a window that carries a
reset when percentages are equal, so Z.ai leads with `This week` and its
reset instead of the rolling 5-hour row with no reset time; windows without a
reset render as `rolling`.

## CDP over the compose network needs a Host:localhost override — Active (2026-08-30)

Chromium's DevTools endpoints (HTTP and WebSocket) reject requests whose
`Host` header is not localhost/127.0.0.1 (hardened ~M66). The collector
container reaches the relay at `http://qwen-browser:9333` (compose service
name), so its natural Host header gets HTTP 500 — and undici (node's fetch
and built-in WebSocket) **silently drops** custom Host headers (forbidden
header per fetch spec), so the override cannot be done with fetch.
`cdp-cookies.mjs` therefore uses `node:http` for the HTTP calls and the `ws`
package for the WebSocket (both allow explicit Host). Symptom if regressed:
`CDP HTTP 500` / `Unexpected token 'H', "Host heade"...` in grab results.

Verified end-to-end 2026-08-30 after the Alibaba re-login: grab 78 cookies
over the compose network → `verifyAliCookie` ok → card shows 65% weekly
(live percentages). The whole chain works: console-tab keepalive → CDP
grab → verify → mirror to settings.json → keepalive refresh.

## Don't default away hardcoded host binds — Historical (2026-08-30 regression)

When the compose file was containerized, the hardcoded
`192.168.1.143:3099` + tailnet port binds became
`${QWEN_UI_BIND:-127.0.0.1}` defaults; khpi5's `.env` had no such var, so
the Qwen desktop silently vanished from the LAN ("page isn't loading").
Lesson: when converting a hardcoded deployment value to an env-var default,
write the old value into the target host's `.env` in the same change and
verify the port still answers on the old address. Compose now supports two
binds (`QWEN_UI_BIND`/`QWEN_UI_BIND2` + ports), defaults stay loopback-only
for fresh installs, and khpi5's `.env` pins LAN + tailnet.

## Per-provider auth model — Active

| Card | Probe | Credential | Renewal |
|---|---|---|---|
| Claude (anthropic) | OAuth usage API with CLI fallback | `~/.claude/.credentials.json` on khpi5 | **automatic**: `claude-token.mjs` refreshes via OAuth refresh_token ≥30 min before expiry (rate-limit/backoff state in `~/.claude/.oauth-refresh.json`); manual re-login only if refresh_token itself expires — SSH tunnel flow in README |
| ChatGPT (openai) | Codex usage API with CLI fallback | opencode `auth.json` OAuth entry | **automatic**: `chatgpt-token.mjs` refreshes via OAuth refresh_token ≥30 min before expiry (rotation written back, backoff state in `~/.local/share/opencode/.openai-oauth-refresh.json`); manual re-login only if the refresh token itself is revoked — `opencode auth login -p openai` |
| Gemini/Antigravity | Daily quota summary and catalogue with CLI fallback | `~/.config/opencode/antigravity-accounts.json` | n/a while account valid (refresh handled inside the plugin's account store; manual re-login via `opencode auth login` → Google (Antigravity) if it ages out) |
| Z.ai | direct quota API (`monitor/usage/quota/limit`) + console subscription API (`biz/subscription/list`) | `auth.json` API key | n/a (long-lived key); billing renewal date read from the subscription endpoint — live plan is **annual**, next renewal 2027-09-22 |
| OpenCode Go | direct usage API | `auth.json` API key (or Web UI Settings mirrored to `auth.json`) | **manual** — key expires; renew in Web UI Settings (or via OpenCode Console + `opencode auth login -p opencode-go` on khpi5) |
| Qwen (Alibaba Token Plan) | token-plan usage API via `bailian-cli` (real percentages); token-plan key probe fallback | main-account AccessKey at `data/bailian/config.json` (self-refreshing console token) + `auth.json` key | **automatic** — token refresh via the AccessKey; browser path retired 2026-09-14 |

A manual `claude login` / `opencode auth login` is a **fallback**, not part of
normal operation. If the dashboard suggests logging in again, first check
`grep skipped collect.log` and the auth matrix above — the 2026-08-25 incident
showed a healthy credential being reported as a login problem.

**OpenCode Go keys expire — renew on khpi5 (2026-10-17 incident).** The
console-issued key carries an expiry date; when it lapses every probe gets
`401 api_key_expired` (last ok 17:50 local, first failure 18:00 local — a hard
cutoff between two scheduled runs) and the card shows the raw error. Renewal is
manual: create a new key in OpenCode Console, then on khpi5 run
`opencode auth login -p opencode-go` and paste it; force a probe with
`curl -X POST http://127.0.0.1:8099/api/collect`. Two traps: (1) re-authenticating
in a browser/console or on another machine changes nothing — the collector reads
only khpi5's `auth.json`; (2) older stacks left that file root-owned because the
collector ran as uid 0, so a dave-side login could be refused —
`sudo chown dave:dave ~/.local/share/opencode/auth.json` once before logging in.
The unprivileged-collector change (2026-10-30, below) prevents new drift, so the
chown is only a one-time migration step. Verified same evening: on-demand
collect returned rolling/weekly/monthly `ok`, all 7 providers green.

**OpenCode Go `rate-limited` is an exhausted cap, not a probe failure
(2026-10-23).** The usage API can answer a window (currently monthly) with
`status: "rate-limited"` and `percent: 100` (100% used) while still returning
that window's percentage and reset time. All three windows were read
successfully; the collector keeps the provider `ok`, marks that row
`(limited)`/`limited: true`, and shows the reset. Only missing windows or
percentages make the provider `partial`/`error`. Do not diagnose this as a key
expiry unless the error is `401 api_key_expired`.

**ChatGPT does not self-refresh on a headless box — Historical gotcha.**
opencode refreshes its openai OAuth token lazily, only while being used
interactively. The collector probes via the external `opencode-quota` CLI,
which reads `auth.json` directly and never triggers a refresh, so the token
aged out (2026-08-26: issued Aug 16 18:23 UTC, expired Aug 26 18:23 UTC, card
died) despite DECISIONS.md previously claiming "auto via opencode". Fixed by
mirroring the Claude pattern in `chatgpt-token.mjs`, called from `collect.mjs`
before every openai probe. Refresh params verified against opencode source
(`packages/opencode/src/plugin/codex.ts`: token endpoint
`https://auth.openai.com/oauth/token`, public client_id, form-urlencoded
refresh grant; refresh tokens rotate on every grant and are written back to
`auth.json`). Do not probe ChatGPT quota through opencode itself as a
"fix" for expiry — it needs interactive usage we don't have here.

## Telegram bot ("AI Usage Manager") — Active

Alerting runs through the existing @BotFather bot configured on khpi5. Wiring,
by design:

- Bot token + chat id live **only** in khpi5 `data/settings.json` (`telegram`
  object); settable/masked via the Settings tab; never in this repo, never in
  docs. Env fallbacks `AIUD_TG_BOT_TOKEN`/`AIUD_TG_CHAT_ID` exist for testing.
- Alerts cover the configured near-exhaustion threshold (default 15%) and
  exhaustion (0%) per provider-window, deduped in the collector state file
  (`data/collector-state.json` in the containerized stack) keyed by window +
  reset time, so each stage fires once per reset period. The fixed 50%/30%
  midpoint stages were removed on 2026-09-08 (see below). Allowance thresholds
  are the ONLY alert source — there are deliberately no cookie/session
  "action needed" notifications (retired 2026-08-26).
- Test channel: Settings tab → *Send test message* (POST `/api/telegram-test`).

**Receipt repair (2026-09-07):** each provider/window retains its own stage
receipts when another window becomes the tightest. New receipts are recorded
independently for Telegram (HTTP success and `ok:true`) and configured webhooks
(their generic HTTP 2xx contract). Failed sends retry on a later fresh collection;
one destination cannot mask another's failure. Exhaustion is its own stage.
State writes use fsync and atomic replacement; malformed/read-failed history is
an explicit error rather than an automatic dedupe reset. Legacy sent records are
preserved, not replayed. Delivery remains at least once across a send/commit crash.
**Superseded 2026-09-08:** Dave approved removing the fixed 50% and 30%
midpoint stages described above. Only the configured near-exhaustion threshold
(default 15%) and exhaustion remain. Old provider/window/destination receipts
are preserved. No retired cookie/session notices are reintroduced.

**Rollover / reset warning alerts (2026-09-17; refined 2026-10-23, 2026-11-13):** To ensure
Dave can make maximum use of AI subscription allowances before they expire, the
collector evaluates the longest durable allowance window **that still has
allowance** per provider (monthly for OpenCode Go and Qwen; weekly for Claude,
OpenAI, Z.ai; Antigravity's `agy-g4argon` and `agy-gemini-weekly` are weekly,
while `agy-g3flash`/`agy-g3image`/`agy-g4hydrogen`/`agy-claude` are 5-hour
rolling buckets and excluded; `agy-3p-weekly` and GPT-OSS stay out of alerts
under the Claude/GPT rule — `agy-claude` used to be multi-day until Google split
the buckets on 2026-11-12, and leaving it classified as weekly caused 2-hourly
false `~12 hours` alerts while unused) and dispatches Telegram
warnings (and configured webhooks) at T-24h and T-12h before reset when
allowance remains (`percentRemaining > 0`).
If the longest window is exhausted, a shorter durable window with remaining
quota can warn instead (e.g. OpenCode Go monthly 0% -> weekly 10%). If 0%
remains in every durable window, no warning is sent (already exhausted).
Deduplication is keyed by window and reset timestamp under
`state.rolloverAlerts[id]`, atomic with fsync, and tracked independently per
destination channel.

Do not create a second bot or hardcode chat ids anywhere.

## Windows workstation needs nothing installed — Active

Every operational task (deploy, diagnose, verify) works over
`ssh -o BatchMode=yes khpi5 "<command>"` from Windows. Multi-command remote
work goes through a local script file pushed with `scp` and run with
`bash /tmp/script.sh` — never inline compound quotes through PowerShell
(PowerShell mangles nested quoting; see infra DECISIONS.md "Multi-command
remote work always goes through `bash -s`"). No WSL, no node, no clone
required locally beyond this checkout.

## Collector runs containerized with its own scheduler — Active (2026-08-30)

The collector is a Docker service (image `aiud-collector`, built from
`collector/Dockerfile`) whose `runner.mjs` owns all scheduling in-process:
collect every 10 min, Alibaba keepalive every 2 h, wall-clock aligned with a
+5 s guard, single-flight by construction (one process spawns everything —
the old flock rule is preserved structurally, not by a lockfile). This kills
the entire class of cron-context bugs (the 2026-08-25 PATH incident was the
archetype: cron's stripped env hid the `claude` binary).

- The image installs `@anthropic-ai/claude-code` globally — the quota CLI's
  anthropic probe **requires** the `claude` binary for credential discovery
  (`claude auth status --json`); without it the probe reports
  `quota_supported: false` even with valid credentials (verified by
  bare-PATH experiment 2026-08-30). Keep the code-level PATH augmentation in
  `runStatusCli()` for plain-node runs.
- The image also patches the quota CLI's status live-entry cap
  (`STATUS_LIVE_ENTRY_LIMIT` 2 → 12) with a build-time guard that **fails
  loudly** if upstream renames the constant. See the Gemini/Antigravity
  decision for why.
- Credential mounts: `CREDENTIALS_ROOT/.claude`, `.config/opencode`,
  `.cache/opencode`, `.local/share/opencode` → `/creds/*` with `HOME=/creds`
  so every credential path resolves exactly as on the host. Refresh writes
  go back through the same mounts.
- Migration from the host-cron era (2026-08-30): the */10 collect and */120
  keepalive crontab entries were removed; the */2 qwen-watchdog entry followed
  on 2026-09-14 with the browser retirement (see Cron inventory).

## Stack services run as the host user, not root — Active (2026-10-30)

The collector was missing the unprivileged user its own Dockerfile comment
promised: there was no `USER` line, so it ran as uid 0 and rewrote mounted
credential files as root.
`~/.claude/.credentials.json` became `root:root 0600`; the interactive `claude`
CLI as dave then reported `loggedIn: false`, and the same drift hit
`~/.cache/opencode/opencode-quota/google-access-tokens.json`,
`~/.local/share/opencode/.openai-oauth-refresh.json`, and the stack's
`data/settings.json`, `data/collector-state.json`, `data/bailian/config.json`.

`docker-compose.yml` now sets `user: "${PUID:-1000}:${PGID:-1000}"` on both
services, and the collector image sets `USER node` so a plain `docker run`
does not default to root (the supported path is compose with the credential
mounts and PUID/PGID). `.env.example` documents `PUID`/`PGID`. khpi5's existing
root-owned files were chowned to `dave:dave` once. Verified after the switch:
the collector runs as uid 1000, all seven providers stay `ok`, `claude auth
status` as dave is logged in again, and the credential/cache/data paths remain
writable.

Do not set `PUID`/`PGID` to a uid that does not own `CREDENTIALS_ROOT` or
`<stack>/data`: the collector loses read access to 0600 credential files and
cannot write `/data`, so providers skip and alert state cannot persist.

## Cron inventory (khpi5, Europe/London) — Active

No crontab entries for this stack. Collect/keepalive scheduling lives inside
the collector container (`runner.mjs`; see the containerized-collector
decision). The old `*/2 qwen-watchdog.sh` host line was removed on 2026-09-14
when the console-session path was retired; the script stays in the repo as an
off-by-default fallback and must be re-added to cron if the `qwen` profile is
ever revived.

## keepalive-and-collect.sh no longer exists — Historical

It once started a second collector every 2 h, racing the */10 entry and
double-sending Telegram alerts; later it was reduced to only running
`keepalive.mjs`. With the browser-retirement decision the wrapper and its
cron line were replaced by a direct `keepalive.mjs` entry (2026-08-26).

## Gemini allowance defaults to G3Flash (non-Claude) — Active (2026-09-05)

Dave uses Google's Gemini AI plan. In the `google-antigravity` probe, the quota
CLI returned multiple model windows (G3Flash, G3Pro, Claude, GPT-OSS at the
time). When Claude or GPT-OSS hit 0%, the card previously selected Claude as the
"worst" window, causing the Gemini card to flash red/critical and report 0%
allowance even when G3Flash was at 100%. The hero number, card status glow,
sparkline representative point, and allowance threshold alerts prioritize
**G3Flash** (and non-Claude Gemini models). Secondary models remain fully
visible in the sub-meters below the hero number. GPT-OSS is no longer an
Antigravity card or alert window (2026-10-23 entry).

## On-demand sync via `/api/collect` trigger — Active (2026-09-05)

Users can trigger an immediate probe from the UI ("Sync Now" button) or API
(`POST /api/collect`) without waiting for the 10-minute boundary or restarting
the collector container. The server writes `/data/collect.trigger`; the
collector runner detects the file and executes a single-flight run
immediately.

## Outbound webhook alerts supported alongside Telegram — Active (2026-09-05)

In addition to the Telegram bot, near-exhaustion threshold and exhaustion
events (the fixed 50%/30% midpoint stages were removed on 2026-09-08) can
optionally dispatch a JSON POST payload to a
configured webhook URL (`AIUD_WEBHOOK_URL` or via Settings), allowing direct
integration with Home Assistant automations or TRMNL sidecars.

## Radeon Cloud card shows fleet load, not allowance - Active (2026-09-20)

The AMD Radeon Cloud Token Factory renders its per-model capacity bars from
`GET https://developer.amd.com.cn/radeon/api/tokenfactory/load`, which answers
anonymously (verified 2026-09-20 from khpi5: HTTP 200, no cookie or key — the
page itself polls it every 20 s). The collector calls it once per run and
emits one `renderType: "load"` entry per model (`state` idle/busy/full,
`label`, `utilization`). Load is display-only: alerts, history sparklines and
the usable/next-reset chips all filter on `renderType: "percent"`, so fleet
congestion never pages anyone and never counts as allowance. A documented
per-key quota endpoint (`GET /api/profile/model-usage` on
`radeon-global.anruicloud.com`, daily USD window + reset) exists if a personal
Radeon allowance card is ever wanted; it needs an `rc-` API key and is
deliberately not wired today.

Re-verified 2026-10-30: `GET /radeon/api/tokenfactory/load` still answers
HTTP 200 with `{models:{...},scope:"fleet"}` and `cache-control: no-store`;
the official Swagger lists the same route, plus `/api/tokenfactory/model`
(needs `?id=`) and `/api/profile/model-usage` (session, 401 anonymously).
The live model set fluctuates (8-10 rows across probes), so the card follows
the feed rather than a fixed catalogue; that is expected, not stale data.

Re-verified 2026-11-24: the feed answers 13 models and its `scope` now reads
`"gateway"` (it was `"fleet"` on 2026-10-30), identical from khpi5 and the
Windows workstation (`x-rc-cache: HIT`). The collector no longer hard-codes a
scope word: the card note repeats the feed's own (`gateway load (utilization
%) · public Token Factory feed`) and the subtitle says "model load". AMD's
`/api/tokenfactory/model?id=<feed id>` answers 404 for these ids, so display
names cannot be cross-checked beyond the feed itself; the card shows the ids
AMD publishes. Do not reintroduce a fixed "fleet" label.

## Dashboard mono font stack leads with Consolas - Active (2026-10-03)

Every card value (hero %, window tags, reset times, mini labels, state chips,
subtitles) renders in `--font-mono`; only the card title uses the display
font. On 2026-10-03 Firefox 157 shaped the previous stack leader
("Cascadia Mono") with zero-width advances: DOM text present and selectable,
computed color/opacity/visibility all normal, but every `.bignum` measured
`0px` wide (`scrollWidth` 0 too, so not a flex/layout collapse) and no glyph
painted. Forcing `Consolas` live in devtools restored all values instantly.
`--font-mono` now leads with `Consolas` (ships with every Windows, most
reliable) and keeps the Cascadia/JetBrains names behind it as progressive
enhancement. Lesson: a single broken named font at the head of the stack
blanks the whole dashboard body with zero console errors.

## Telegram alert hygiene and `aiud-bot` sidecar — Active (2026-11-22)

Upgraded `AI Usage Manager` (`@ai_usage_allowance_bot`) from plain-text
collector alerts to quiet, actionable quota guidance backed by an interactive
`aiud-bot` sidecar:

- **Alert hygiene & guidance (`collector/collect.mjs`)**: reads shared
  `/data/bot-state.json` (`mute5hUntil` suppresses short 5h exhaustion alerts;
  `quietUntil` mutes rollover alerts); appends "Best headroom now" + inline
  keyboard (`aiud:board`, ping-on-reset, mute/dashboard buttons) on durable
  exhaustion alerts; deduplicates provider authentication-expiry alerts
  (`401`/`403` / cookie expired); emits one-shot "back online" recovery notices
  when durable windows reset; and formats alerts in escaped HTML with
  `disable_web_page_preview: true`.
- **`aiud-bot` sidecar (`bot/`)**: long-polling Python bot + PNG visual quota
  board renderer (`board_render.py`, `86,143` bytes live) serving `/status`,
  `/best`, `/resets`, `/refresh`, `/mute5h`, `/quiet`, `/help`, and inline
  callbacks sharing `/data/bot-state.json` (`node --test` `23/23` local &
  `22/22` container, `pytest` `3/3`).

---

Related: `README.md` (architecture, API, login flows) · infra repo
`docs/protocols/ai-agent-reference.md` (SSH aliases) · infra
`DECISIONS.md` (cross-repo rules: bash -s rule, alert tiers, repo ownership).

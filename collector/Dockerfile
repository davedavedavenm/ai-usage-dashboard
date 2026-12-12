FROM node:22-slim

# Platform-aware: @anthropic-ai/claude-code ships native per-arch binaries as
# optional deps; npm installs the right one for the build platform.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*

# Claude CLI: the quota CLI's anthropic probe shells out to `claude auth status`
# for credential discovery — without the binary the Claude card reads
# quota_supported:false even with valid credentials (verified 2026-08-30).
RUN npm install -g @anthropic-ai/claude-code

# bailian-cli: token-plan usage API (Qwen percentages) on the main-account
# AccessKey stored at /data/bailian (BAILIAN_CONFIG_DIR). --ignore-scripts
# skips the skill installer — not needed here.
RUN npm install -g bailian-cli --ignore-scripts

WORKDIR /collector

# Dependencies first (layer cache): opencode-quota CLI + the patched status cap.
COPY package.json package-lock.json ./
RUN npm ci

# The OpenTUI Babel resolver expects glob 9's default export. The patched
# glob 14 exports hasMagic and sync on the CommonJS namespace instead.
# Exercise a wildcard root so an incompatible upgrade fails during build.
RUN node -e '\
  const fs = require("node:fs"); \
  const f = "node_modules/babel-plugin-module-resolver/lib/normalizeOptions.js"; \
  const src = fs.readFileSync(f, "utf8"); \
  const before = "_interopRequireDefault(require(\"glob\"))"; \
  if (!src.includes(before)) throw Error("Review glob override: resolver import changed"); \
  fs.writeFileSync(f, src.replace(before, "{ default: require(\"glob\") }")); \
  require("@babel/core").transformSync("const example = 1", { \
    configFile: false, babelrc: false, plugins: [["module-resolver", { root: ["./node_modules/@babel/*"] }]] \
  });'

# Patch the CLI's status live-entry cap from 2 to 12. The google-antigravity
# probe reports one window per configured model (googleModels), and the
# stock cap of 2 silently drops the rest. Upstream cap: quota-status.js
# STATUS_LIVE_ENTRY_LIMIT. This sed fails the build if upstream renames the
# constant (loud, not silent — we'd rather break the build than lose windows).
RUN node -e '\
  const fs = require("fs"); \
  const f = "node_modules/@slkiser/opencode-quota/dist/lib/quota-status.js"; \
  let s = fs.readFileSync(f, "utf8"); \
  const before = "const STATUS_LIVE_ENTRY_LIMIT = 2;"; \
  const after = "const STATUS_LIVE_ENTRY_LIMIT = 12;"; \
  if (!s.includes(before)) { console.error("PATCH GUARD FAILED: upstream cap constant not found in " + f + " — inspect new version before repatching"); process.exit(1); } \
  fs.writeFileSync(f, s.replace(before, after)); \
  console.log("patched STATUS_LIVE_ENTRY_LIMIT 2 -> 12 in " + f); \
  const tf = "node_modules/@slkiser/opencode-quota/dist/lib/types.js"; \
  let ts = fs.readFileSync(tf, "utf8"); \
  const g3proHead = "    G3PRO: {"; \
  const g4argonAndG3proHead = "    G4ARGON: { key: \"gemini-4-argon\", altKey: \"gemini-4-argon-high|gemini-4-argon-medium|gemini-4-argon-low|gemini-4-argon-contributor|gemini-4-pro|gemini-4-flash\", display: \"G4Argon\" }, G3PRO: {"; \
  const flashBefore = "altKey: \"gemini-3-flash-medium|gemini-3-flash-high|gemini-3-flash-low|gemini-3-5-flash-medium|gemini-3-5-flash-high|gemini-3-5-flash-low|gemini-3.5-flash-medium|gemini-3.5-flash-high|gemini-3.5-flash-low\","; \
  const flashAfter = "altKey: \"gemini-3.8-flash-high|gemini-3.8-flash-medium|gemini-3.8-flash-low|gemini-3.8-flash-tiered|gemini-3.6-flash-high|gemini-3.6-flash-medium|gemini-3.6-flash-low|gemini-3-flash-medium|gemini-3-flash-high|gemini-3-flash-low|gemini-3-5-flash-medium|gemini-3-5-flash-high|gemini-3-5-flash-low|gemini-3.5-flash-medium|gemini-3.5-flash-high|gemini-3.5-flash-low\","; \
  const claudeBefore = "altKey: \"claude-opus-4-5-thinking|claude-opus-4-5|claude-sonnet-4-6|claude-sonnet-4-6-thinking|claude-opus-4-6|gemini-claude-sonnet-4-6|gemini-claude-opus-4-6-thinking\","; \
  const claudeAfter = "altKey: \"claude-opus-5-5-high|claude-opus-5-5-medium|claude-opus-5-5-low|claude-sonnet-5-5-high|claude-sonnet-5-5-medium|claude-sonnet-5-5-low|claude-opus-4-5-thinking|claude-opus-4-5|claude-sonnet-4-6|claude-sonnet-4-6-thinking|claude-opus-4-6|gemini-claude-sonnet-4-6|gemini-claude-opus-4-6-thinking\","; \
  const imgBefore = "G3IMAGE: { key: \"gemini-3-pro-image\", display: \"G3Image\" },"; \
  const imgAfter = "G3IMAGE: { key: \"gemini-3.1-flash-image\", altKey: \"gemini-3-pro-image|gemini-3.1-flash-image-preview\", display: \"G3Image\" },"; \
  if (!ts.includes(g3proHead) || !ts.includes(flashBefore) || !ts.includes(claudeBefore) || !ts.includes(imgBefore)) { console.error("PATCH GUARD FAILED: GOOGLE_MODEL_KEYS shape changed in " + tf); process.exit(1); } \
  ts = ts.replace(g3proHead, g4argonAndG3proHead).replace(flashBefore, flashAfter).replace(claudeBefore, claudeAfter).replace(imgBefore, imgAfter); \
  fs.writeFileSync(tf, ts); \
  console.log("patched GOOGLE_MODEL_KEYS (G4Argon + Claude 5.5 + G3Image 3.1 + G3Flash 3.6/3.8) in " + tf); \
  const cf = "node_modules/@slkiser/opencode-quota/dist/lib/config.js"; \
  let cs = fs.readFileSync(cf, "utf8"); \
  const validBefore = "[\"G3PRO\", \"G3FLASH\", \"CLAUDE\", \"G3IMAGE\", \"GPTOSS\"]"; \
  const validAfter = "[\"G4ARGON\", \"G3PRO\", \"G3FLASH\", \"CLAUDE\", \"G3IMAGE\", \"GPTOSS\"]"; \
  if (!cs.includes(validBefore)) { console.error("PATCH GUARD FAILED: isValidGoogleModelId list not found in " + cf); process.exit(1); } \
  fs.writeFileSync(cf, cs.replace(validBefore, validAfter)); \
  console.log("patched isValidGoogleModelId (added G4ARGON) in " + cf); \
  const af = "node_modules/@slkiser/opencode-quota/dist/lib/anthropic.js"; \
  let as = fs.readFileSync(af, "utf8"); \
  const toBefore = "const CLAUDE_COMMAND_TIMEOUT_MS = 3_000;"; \
  const toAfter = "const CLAUDE_COMMAND_TIMEOUT_MS = 15_000;"; \
  if (!as.includes(toBefore)) { console.error("PATCH GUARD FAILED: CLAUDE_COMMAND_TIMEOUT_MS not found in " + af); process.exit(1); } \
  fs.writeFileSync(af, as.replace(toBefore, toAfter)); \
  console.log("patched CLAUDE_COMMAND_TIMEOUT_MS 3000 -> 15000 in " + af);'

# Antigravity per-model quota: the pinned CLI asks production, which serves a
# frozen 100% Gemini snapshot (2026-11-08), while Antigravity's own client and
# the live numbers come from the daily host. Point the CLI at daily so G3Flash/
# G3Image track real usage. Guard fails the build if the constant moves.
RUN node -e '\
  const fs = require("fs"); \
  const f = "node_modules/@slkiser/opencode-quota/dist/lib/google.js"; \
  const before = "const GOOGLE_QUOTA_API_URL = \"https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels\";"; \
  const after = "const GOOGLE_QUOTA_API_URL = \"https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels\";"; \
  const s = fs.readFileSync(f, "utf8"); \
  if (!s.includes(before)) { console.error("PATCH GUARD FAILED: GOOGLE_QUOTA_API_URL not found in " + f); process.exit(1); } \
  fs.writeFileSync(f, s.replace(before, after)); \
  console.log("patched GOOGLE_QUOTA_API_URL -> daily host in " + f);'

# Load the actual status command and Google probe without credentials.
RUN node_modules/.bin/opencode-quota status --help > /dev/null && \
    node --input-type=module -e 'import "./node_modules/@slkiser/opencode-quota/dist/lib/google.js"'

COPY *.mjs ./

# Unprivileged runtime user; HOME is the mounted creds root so every
# credential lookup (~/.claude, ~/.config/opencode, ~/.cache/opencode,
# ~/.local/share/opencode) resolves exactly as on the host.
ENV HOME=/creds
ENV AIUD_DATA_DIR=/data
ENV AIUD_SETTINGS_PATH=/data/settings.json

# Unprivileged fallback for plain `docker run`; compose overrides this with
# PUID/PGID so token refreshes stay owned by the host user.
USER node

CMD ["node", "runner.mjs"]

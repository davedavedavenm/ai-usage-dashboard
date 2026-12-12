import test from 'node:test';
import assert from 'node:assert/strict';
import { antigravityReport, QUOTA_SUMMARY_URLS, FETCH_MODELS_URLS } from './google-plan.mjs';

test('weekly lockout has only real weekly percentages and no phantom CLI models', () => {
  const weekly = ['agy-gemini-weekly', 'agy-3p-weekly'].map(window => ({
    window, renderType: 'percent', percentRemaining: 0,
  }));
  const model = { name: 'Gemini Neon', window: 'agy-g4neon', renderType: 'value', value: 'Weekly cap' };
  const picker = { entries: [model], thirdParty: ['Claude Opus 5.5'], capped: true };
  const report = antigravityReport({ weekly, fiveHour: [], picker }, { entries: [
    { name: 'G3Flash', window: 'agy-g3flash' }, { name: 'Claude', window: 'agy-claude' },
  ] });
  assert.equal(report.status, 'ok');
  assert.deepEqual(report.entries, [model, ...weekly]);
  assert.match(report.note, /5h limit is inactive/);
  assert.equal(antigravityReport({ weekly, fiveHour: [] }).status, 'partial');
});

test('Antigravity quota summary asks the daily host first, production only as fallback', () => {
  // 2026-11-08: the same token/project/UA returned G4Argon 0.84% with a 22 h
  // reset from production and 85% with the 15 Nov weekly reset from daily;
  // daily matched the desktop "View Usage" panel, production did not. Do not
  // reorder without re-checking against a fresh panel reading.
  assert.equal(
    QUOTA_SUMMARY_URLS[0],
    'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
  );
  assert.equal(
    QUOTA_SUMMARY_URLS[1],
    'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
  );
});

test('Antigravity model catalogue also asks the daily host first', () => {
  // 2026-11-12: Gemini 4 Hydrogen is only listed by the daily host; production
  // still returns the older catalogue without it.
  assert.equal(
    FETCH_MODELS_URLS[0],
    'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels',
  );
  assert.equal(
    FETCH_MODELS_URLS[1],
    'https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels',
  );
});

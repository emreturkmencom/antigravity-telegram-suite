'use strict';

const assert = require('assert');
const path = require('path');

if (!process.env.GOOGLE_CLIENT_ID) process.env.GOOGLE_CLIENT_ID = 'test-client-id';
if (!process.env.GOOGLE_CLIENT_SECRET) process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';

const { loadLocale, t } = require('../src/i18n');
const accountManager = require('../src/account_manager');
const {
    normalizeResetTime,
    extractRemainingFraction,
    normalizeQuotaGroups,
    extractCreditsInfo,
    selectFallbackModels,
    formatQuotaCardHtml,
} = require('../src/quota_formatter');

console.log('🧪 Running Quota & Account Quota UI tests...');

// 1. Verify quota.not_found vs quota.account_not_found across all 7 locales
const LOCALES = ['en', 'tr', 'de', 'es', 'fr', 'ko', 'zh'];
for (const lang of LOCALES) {
    loadLocale(lang);
    const generalNotFound = t('quota.not_found');
    assert.ok(!generalNotFound.includes('{id}'), `quota.not_found in ${lang} must not contain uninterpolated {id}`);
    assert.notStrictEqual(generalNotFound, 'quota.not_found', `quota.not_found missing in ${lang}`);

    const accNotFound = t('quota.account_not_found', { id: 42 });
    assert.ok(accNotFound.includes('42'), `quota.account_not_found in ${lang} must interpolate #42`);
    assert.ok(!accNotFound.includes('{id}'), `quota.account_not_found in ${lang} must replace {id}`);
}
console.log('  ✅ Locale separation (quota.not_found vs quota.account_not_found) passed across 7 languages');

// 2. Verify User-Agent version >= 2.36.0 (never legacy 2.0.3 which omits Gemini Models)
const ua = accountManager.buildUserAgent();
assert.ok(/^antigravity\/\d+\.\d+\.\d+\s+/.test(ua), `Unexpected User-Agent format: ${ua}`);
assert.ok(!ua.includes('2.0.3'), `User-Agent must not use legacy 2.0.3: ${ua}`);

process.env.ANTIGRAVITY_VERSION = '2.99.1';
assert.ok(accountManager.buildUserAgent().startsWith('antigravity/2.99.1 '), 'ANTIGRAVITY_VERSION override failed');
delete process.env.ANTIGRAVITY_VERSION;
console.log('  ✅ Dynamic Antigravity User-Agent version resolution passed');

// 3. Verify Protobuf-ES (CDP lsClient/Redux) & REST JSON quota normalization
const nowMs = Date.parse('2026-11-30T19:00:00Z');
const protoTimestamp = { seconds: String(Math.floor((nowMs + 5 * 86400000 + 2 * 3600000) / 1000)), nanos: 0 };
assert.ok(normalizeResetTime(protoTimestamp).startsWith('2026-12-05T21:00:00'), 'Protobuf Timestamp conversion failed');

const protoBucket = { remaining: { case: 'remainingFraction', value: 0.73718625 } };
assert.strictEqual(extractRemainingFraction(protoBucket), 0.73718625);

const cdpWrappedSummary = {
    response: {
        groups: [
            {
                displayName: 'Gemini Models',
                buckets: [
                    {
                        bucketId: 'gemini-weekly',
                        displayName: 'Weekly Limit Remaining',
                        window: 'weekly',
                        remaining: { case: 'remainingFraction', value: 0.66 },
                        resetTime: protoTimestamp,
                        disabled: false,
                    },
                    {
                        bucketId: 'gemini-5h',
                        displayName: 'Five Hour Limit Remaining',
                        window: '5h',
                        remaining: { case: 'remainingFraction', value: 0.72 },
                        resetTime: { seconds: String(Math.floor((nowMs + 4 * 3600000 + 30 * 60000) / 1000)), nanos: 0 },
                        disabled: false,
                    },
                ],
            },
            {
                displayName: 'Claude and GPT models',
                buckets: [
                    {
                        bucketId: '3p-weekly',
                        window: 'weekly',
                        remainingFraction: 0,
                        resetTime: '2026-12-02T07:00:00Z',
                    },
                    {
                        bucketId: '3p-5h',
                        window: '5h',
                        remainingFraction: 1,
                        disabled: true,
                    },
                ],
            },
        ],
    },
};

const parsedGroups = accountManager.parseQuotaGroups(cdpWrappedSummary);
assert.strictEqual(parsedGroups.length, 2);
assert.strictEqual(parsedGroups[0].display_name, 'Gemini Models');
assert.strictEqual(parsedGroups[0].buckets[0].remaining_fraction, 0.66);
assert.strictEqual(parsedGroups[1].buckets[1].disabled, true);
console.log('  ✅ Connect-RPC Protobuf & REST quota group normalization passed');

// 4. Verify AI Credits extraction (free vs zero vs non-zero)
assert.strictEqual(extractCreditsInfo(undefined, undefined), undefined);
assert.deepStrictEqual(
    extractCreditsInfo([{ creditType: 'GOOGLE_ONE_AI', minimumCreditAmountForUsage: '50' }]),
    { credits: 0, minimum_for_usage: 50 }
);
assert.deepStrictEqual(
    extractCreditsInfo([{ creditAmount: '1250', minimumCreditAmountForUsage: '50' }], { availableCredits: 1250, useAICredits: true }),
    { credits: 1250, minimum_for_usage: 50, enabled: true }
);
console.log('  ✅ AI Credits extraction passed');

// 5. Verify HTML card formatting: <1%, paused 5h bucket when weekly=0%, and HTML entity escaping
loadLocale('tr');
const htmlCard = formatQuotaCardHtml(
    {
        name: 'User <Admin> & Co',
        email: 'user@example.com',
        numericId: 3,
        token: { refresh_token: 'rt_test', expiry_timestamp: Math.floor(nowMs / 1000) + 3600 },
    },
    {
        subscription_tier: 'Google AI Pro',
        ai_credits: { credits: 1500 },
        quota_groups: [
            {
                display_name: 'Gemini Models',
                buckets: [
                    {
                        bucket_id: 'gemini-weekly',
                        window: 'weekly',
                        remaining_fraction: 0.0027,
                        reset_time: '2026-12-05T21:00:00Z',
                        disabled: false,
                    },
                    {
                        bucket_id: 'gemini-5h',
                        window: '5h',
                        remaining_fraction: 0.5,
                        reset_time: '2026-11-30T23:30:00Z',
                        disabled: false,
                    },
                ],
            },
            ...parsedGroups.slice(1),
        ],
        banked_resets: 2,
    },
    t,
    { source: 'account', nowMs }
);

assert.ok(htmlCard.includes('User &lt;Admin&gt; &amp; Co'), 'Account name must be HTML-escaped');
assert.ok(htmlCard.includes('Gemini Modelleri'), 'Gemini group heading should be localized in TR');
assert.ok(htmlCard.includes('Claude ve GPT Modelleri'), 'Claude/GPT group heading should be localized in TR');
assert.ok(htmlCard.includes('&lt;1%'), 'Sub-1% non-zero quota must show <1% instead of 0%');
assert.ok(htmlCard.includes('Haftalık limit dolduğu için pasif'), 'Disabled 5h bucket must show paused note instead of 100%');
assert.ok(!htmlCard.includes('<b>100%</b>'), 'Paused 5h bucket must NOT render misleading 100%');
assert.ok(htmlCard.includes('1,500'), 'AI credits should be formatted');
assert.ok(htmlCard.includes('<b>2</b>'), 'Banked resets should be rendered when > 0');
console.log('  ✅ Rich HTML card rendering (<1%, paused 5h bucket, HTML escaping) passed');

// 6. Verify fallback per-model deduplication & resilience against stale QUOTA_DISPLAY_MODELS
const rawModels = {
    'gemini-4-carbon-high': { displayName: 'Gemini 4 Carbon (High)', quotaInfo: { remainingFraction: 0.8 }, recommended: true },
    'gemini-4-carbon-medium': { displayName: 'Gemini 4 Carbon (Medium)', quotaInfo: { remainingFraction: 0.8 }, recommended: false },
    'gemini-4-carbon-low': { displayName: 'Gemini 4 Carbon (Low)', quotaInfo: { remainingFraction: 0.8 }, recommended: false },
    'claude-opus-5-5-high': { displayName: 'Claude Opus 5.5 (High)', quotaInfo: { remainingFraction: 0.5 }, recommended: true },
    'tab_flash_lite_preview': { displayName: 'Tab Flash Lite', quotaInfo: { remainingFraction: 1 }, recommended: false },
};
const deduped = selectFallbackModels(rawModels, 'Claude Opus 4.6,Gemini 3.1 Pro');
assert.strictEqual(deduped.length, 2, 'Stale filter matching 0 models must fall back to deduplicated current models');
assert.strictEqual(deduped[0][1].displayName, 'Gemini 4 Carbon');
assert.strictEqual(deduped[1][1].displayName, 'Claude Opus 5.5');
console.log('  ✅ Per-model effort deduplication & stale QUOTA_DISPLAY_MODELS fallback passed');

loadLocale('en');
console.log('✅ All Quota & Account Quota UI tests passed!');

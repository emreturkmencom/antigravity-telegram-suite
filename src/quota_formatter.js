'use strict';

/**
 * quota_formatter.js
 *
 * Shared normalizer and Telegram HTML card renderer for Antigravity 2.36+
 * Account & Model Quota displays (used by /quota, /accounts -> Quota, and /getinfo).
 */

const TRACKED_MODEL_RE = /^(gemini|claude|gpt|orchestrator|image|imagen)/i;
const INTERNAL_SKIP_MODEL_RE = /(autocomplete|inline|^tab_|tab_flash|tab_jump)/i;
const EFFORT_SUFFIX_RE = /\s*\((?:low|medium|high|xhigh|extra(?:\s+high)?|tiered)\)\s*$/i;

/**
 * Escape text for Telegram strict HTML parse_mode.
 * @param {any} value
 * @returns {string}
 */
function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/**
 * Normalize a reset timestamp from REST ISO string, Protobuf Timestamp ({ seconds, nanos }),
 * or Unix epoch into an ISO-8601 string (or '' if invalid/missing).
 *
 * @param {any} rawResetTime
 * @returns {string}
 */
function normalizeResetTime(rawResetTime) {
    if (!rawResetTime) return '';

    if (typeof rawResetTime === 'string') {
        const trimmed = rawResetTime.trim();
        if (!trimmed) return '';
        const ms = Date.parse(trimmed);
        return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
    }

    if (typeof rawResetTime === 'number' && Number.isFinite(rawResetTime) && rawResetTime > 0) {
        const ms = rawResetTime > 1e12 ? rawResetTime : rawResetTime * 1000;
        return new Date(ms).toISOString();
    }

    if (typeof rawResetTime === 'object' && rawResetTime.seconds != null) {
        const secs = Number(rawResetTime.seconds);
        const nanos = Number(rawResetTime.nanos || 0);
        if (Number.isFinite(secs) && secs > 0) {
            return new Date(secs * 1000 + Math.floor((Number.isFinite(nanos) ? nanos : 0) / 1e6)).toISOString();
        }
    }

    return '';
}

/**
 * Extract remaining fraction [0..1] from either REST JSON (`remainingFraction`),
 * Connect/Protobuf-ES oneof (`remaining: { case: 'remainingFraction', value }`),
 * or normalized snake_case (`remaining_fraction`).
 *
 * @param {object} item
 * @returns {number}
 */
function extractRemainingFraction(item) {
    if (!item || typeof item !== 'object') return 0;

    let val = null;
    if (typeof item.remainingFraction === 'number') {
        val = item.remainingFraction;
    } else if (typeof item.remaining_fraction === 'number') {
        val = item.remaining_fraction;
    } else if (item.remaining && typeof item.remaining === 'object' && typeof item.remaining.value === 'number') {
        val = item.remaining.value;
    } else if (typeof item.percentage === 'number') {
        val = item.percentage / 100;
    }

    if (val === null || !Number.isFinite(val)) return 0;
    return Math.max(0, Math.min(1, val));
}

/**
 * Normalize raw quota summary groups from either REST `retrieveUserQuotaSummary`,
 * Connect-RPC / Redux `modelQuotaApi`, or cached `quota_groups`.
 *
 * @param {Array|undefined|null} rawGroups
 * @returns {Array}
 */
function normalizeQuotaGroups(rawGroups) {
    if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
        return [];
    }

    return rawGroups
        .filter(group => group && typeof group === 'object')
        .map(group => ({
            display_name: group.display_name || group.displayName || '',
            description: group.description || '',
            buckets: Array.isArray(group.buckets)
                ? group.buckets
                    .filter(bucket => bucket && typeof bucket === 'object')
                    .map(bucket => ({
                        bucket_id: bucket.bucket_id || bucket.bucketId || '',
                        window: bucket.window || '',
                        remaining_fraction: extractRemainingFraction(bucket),
                        reset_time: normalizeResetTime(bucket.reset_time ?? bucket.resetTime),
                        disabled: Boolean(bucket.disabled),
                        display_name: bucket.display_name || bucket.displayName || '',
                        description: bucket.description || '',
                    }))
                : [],
        }))
        .filter(group => group.display_name || group.buckets.length > 0);
}

/**
 * Extract AI Credits metadata from `availableCredits` array and/or Redux `credits` slice.
 * Returns undefined for free tiers that have no AI credits configuration.
 *
 * @param {Array|undefined} availableCreditsList
 * @param {object|undefined} reduxCredits
 * @returns {{ credits: number, minimum_for_usage?: number, enabled?: boolean }|undefined}
 */
function extractCreditsInfo(availableCreditsList, reduxCredits) {
    const hasList = Array.isArray(availableCreditsList) && availableCreditsList.length > 0;
    const hasRedux = reduxCredits && typeof reduxCredits === 'object' && typeof reduxCredits.availableCredits === 'number';

    if (!hasList && !hasRedux) {
        return undefined;
    }

    let credits = 0;
    let minimumForUsage;
    let enabled;

    if (hasList) {
        const first = availableCreditsList[0] || {};
        if (first.creditAmount != null) {
            const parsed = parseInt(String(first.creditAmount), 10);
            if (Number.isFinite(parsed)) credits = parsed;
        }
        if (first.minimumCreditAmountForUsage != null) {
            const minParsed = parseInt(String(first.minimumCreditAmountForUsage), 10);
            if (Number.isFinite(minParsed)) minimumForUsage = minParsed;
        }
    }

    if (hasRedux) {
        if (Number.isFinite(reduxCredits.availableCredits) && reduxCredits.availableCredits > credits) {
            credits = reduxCredits.availableCredits;
        }
        if (typeof reduxCredits.useAICredits === 'boolean') {
            enabled = reduxCredits.useAICredits;
        }
        if (minimumForUsage === undefined && Number.isFinite(reduxCredits.minimumCreditAmountForUsage)) {
            minimumForUsage = reduxCredits.minimumCreditAmountForUsage;
        }
    }

    const result = { credits };
    if (minimumForUsage !== undefined) result.minimum_for_usage = minimumForUsage;
    if (enabled !== undefined) result.enabled = enabled;
    return result;
}

/**
 * Format an ISO reset timestamp into a localized compact relative string
 * (e.g. "5g 1sa" in TR, "5d 1h" in EN). Returns '' if missing or already past.
 *
 * @param {string} isoString
 * @param {Function} t
 * @param {number} [nowMs]
 * @returns {string}
 */
function formatRelativeReset(isoString, t, nowMs = Date.now()) {
    const normalized = normalizeResetTime(isoString);
    if (!normalized) return '';

    const diffMs = Date.parse(normalized) - nowMs;
    if (!Number.isFinite(diffMs) || diffMs <= 0) return '';

    const totalMins = Math.max(1, Math.floor(diffMs / 60000));
    const days = Math.floor(totalMins / 1440);
    const hours = Math.floor((totalMins % 1440) / 60);
    const mins = totalMins % 60;

    if (days > 0) {
        return t('quota.time_days_hours', { days, hours });
    }
    if (hours > 0) {
        return t('quota.time_hours_mins', { hours, mins });
    }
    return t('quota.time_mins', { mins });
}

/**
 * Resolve localized group heading with icon for Antigravity quota groups.
 *
 * @param {string} rawDisplayName
 * @param {Function} t
 * @returns {string} HTML fragment
 */
function formatGroupHeading(rawDisplayName, t) {
    const raw = (rawDisplayName || '').trim();
    if (/^gemini\b/i.test(raw)) {
        return `✨ <b>${escapeHtml(t('quota.group_gemini'))}</b>`;
    }
    if (/claude/i.test(raw) && /gpt/i.test(raw)) {
        return `🤖 <b>${escapeHtml(t('quota.group_claude_gpt'))}</b>`;
    }
    if (/claude/i.test(raw)) {
        return `🤖 <b>${escapeHtml(raw)}</b>`;
    }
    return `📦 <b>${escapeHtml(raw || t('quota.model_quota_title').replace(/<[^>]+>/g, '').trim())}</b>`;
}

/**
 * Resolve localized bucket label with icon (Weekly, 5-Hour, Daily, or custom).
 *
 * @param {object} bucket
 * @param {Function} t
 * @returns {string} HTML-safe label
 */
function formatBucketHeading(bucket, t) {
    const win = (bucket.window || '').toLowerCase();
    const hint = `${bucket.bucket_id || ''} ${bucket.display_name || ''}`.toLowerCase();

    if (win === 'weekly' || hint.includes('weekly')) {
        return `📅 ${escapeHtml(t('quota.window_weekly'))}`;
    }
    if (win === '5h' || hint.includes('5h') || hint.includes('five hour') || hint.includes('5-hour')) {
        return `⚡ ${escapeHtml(t('quota.window_5h'))}`;
    }
    if (win === 'daily' || hint.includes('daily')) {
        return `📆 ${escapeHtml(t('quota.window_daily'))}`;
    }
    return `• ${escapeHtml(bucket.display_name || bucket.bucket_id || 'Quota')}`;
}

/**
 * Deduplicate per-model fallback entries by collapsing identical effort variants
 * (e.g. Low/Medium/High/XHigh sharing the same fraction) into one clean family row.
 *
 * @param {object} modelsMap
 * @param {string} [filterRaw]
 * @returns {Array<[string, object]>}
 */
function selectFallbackModels(modelsMap, filterRaw = '') {
    if (!modelsMap || typeof modelsMap !== 'object') return [];

    const allTracked = Object.entries(modelsMap).filter(([modelId, info]) => {
        if (!info || typeof info !== 'object') return false;
        const label = info.displayName || modelId;
        if (INTERNAL_SKIP_MODEL_RE.test(modelId) || INTERNAL_SKIP_MODEL_RE.test(label)) return false;
        return TRACKED_MODEL_RE.test(modelId) || TRACKED_MODEL_RE.test(label);
    });

    if (allTracked.length === 0) return [];

    const filterTerms = String(filterRaw || '')
        .split(',')
        .map(s => s.trim().toLowerCase())
        .filter(Boolean);

    let candidates = allTracked;
    if (filterTerms.length > 0) {
        const filtered = allTracked.filter(([modelId, info]) => {
            const hay = `${modelId} ${info.displayName || ''}`.toLowerCase();
            return filterTerms.some(term => hay.includes(term));
        });
        // If .env has stale model names from an older release that match 0 models,
        // gracefully fall back to all current tracked models instead of showing empty data.
        if (filtered.length > 0) {
            candidates = filtered;
        }
    }

    // Collapse effort variants (Low/Medium/High/XHigh) that share identical quota state
    const byFamily = new Map();
    for (const [modelId, info] of candidates) {
        const rawDisplay = (info.displayName || modelId).trim();
        const familyDisplay = rawDisplay.replace(EFFORT_SUFFIX_RE, '').trim() || rawDisplay;
        const frac = info.unlimited || info.quotaInfo === null
            ? 'unlimited'
            : Math.round(extractRemainingFraction(info.quotaInfo || info) * 1000);
        const dedupeKey = `${familyDisplay.toLowerCase()}::${frac}`;

        if (!byFamily.has(dedupeKey)) {
            byFamily.set(dedupeKey, [
                modelId,
                {
                    ...info,
                    displayName: familyDisplay,
                },
            ]);
        } else if (info.recommended) {
            byFamily.get(dedupeKey)[1].recommended = true;
        }
    }

    const priority = (label) => {
        if (/^gemini\s*4/i.test(label)) return 0;
        if (/^orchestrator/i.test(label)) return 1;
        if (/^gemini/i.test(label)) return 2;
        if (/^claude/i.test(label)) return 3;
        return 4;
    };

    return Array.from(byFamily.values()).sort(([, a], [, b]) => {
        const pDiff = priority(a.displayName) - priority(b.displayName);
        if (pDiff !== 0) return pDiff;
        const recDiff = (a.recommended ? 0 : 1) - (b.recommended ? 0 : 1);
        if (recDiff !== 0) return recDiff;
        return (a.displayName || '').localeCompare(b.displayName || '');
    });
}

/**
 * Render a unified Telegram HTML card for Antigravity Account & Model Quota.
 *
 * @param {object} account - { name?, email?, numericId?, token? }
 * @param {object} quotaData - { subscription_tier?, ai_credits?, quota_groups?, banked_resets?, models?, _unlimited? }
 * @param {Function} t - i18n translate function
 * @param {object} [options] - { source?: 'live'|'account'|'offline_fallback', nowMs?: number }
 * @returns {string} Telegram HTML
 */
function formatQuotaCardHtml(account = {}, quotaData = {}, t, options = {}) {
    const nowMs = options.nowMs || Date.now();
    const source = options.source || 'account';
    const L = [];

    // ── Header ──
    const title = source === 'live'
        ? t('quota.live_title')
        : t('quota.info_title');
    L.push(title);
    L.push('━'.repeat(22));

    if (source === 'offline_fallback') {
        L.push(t('quota.offline_fallback_note'));
    }

    const displayName = (account.name || account.email || '').trim();
    if (displayName) {
        L.push(t('quota.user', { name: escapeHtml(displayName) }));
    }
    if (account.email) {
        L.push(t('quota.email', { email: escapeHtml(account.email) }));
    }
    if (account.numericId != null) {
        L.push(t('quota.id', { id: escapeHtml(account.numericId) }));
    }

    const tier = String(quotaData.subscription_tier || quotaData._tier || '')
        .replace(/_/g, ' ')
        .trim();
    if (tier) {
        L.push(t('quota.tier', { tier: escapeHtml(tier) }));
    }

    const creditsObj = quotaData.ai_credits && typeof quotaData.ai_credits === 'object'
        ? quotaData.ai_credits
        : null;
    if (creditsObj && typeof creditsObj.credits === 'number' && Number.isFinite(creditsObj.credits)) {
        const formattedCredits = creditsObj.credits.toLocaleString('en-US');
        L.push(t('quota.credits', { credits: escapeHtml(formattedCredits) }));
    }

    // ── Quota Groups (New Antigravity 2.36+ UI) ──
    const groups = normalizeQuotaGroups(quotaData.quota_groups || quotaData.groups);
    const trackedModels = groups.length === 0
        ? selectFallbackModels(quotaData.models, options.quotaDisplayModels ?? process.env.QUOTA_DISPLAY_MODELS)
        : [];

    if (groups.length > 0) {
        L.push('');
        L.push(t('quota.detailed_quota_title'));
        L.push('━'.repeat(22));

        groups.forEach((group, groupIdx) => {
            if (groupIdx > 0) L.push('');
            L.push(formatGroupHeading(group.display_name, t));

            const weeklyExhausted = group.buckets.some(b => {
                const isWeekly = (b.window || '').toLowerCase() === 'weekly' || /weekly/i.test(b.bucket_id);
                return isWeekly && b.remaining_fraction <= 0;
            });

            for (const bucket of group.buckets) {
                L.push(formatBucketHeading(bucket, t));

                const isFiveHour = (bucket.window || '').toLowerCase() === '5h' ||
                    /5h|five.?hour|5-hour/i.test(`${bucket.bucket_id} ${bucket.display_name}`);
                const isPausedByWeekly = Boolean(bucket.disabled) || (isFiveHour && weeklyExhausted);

                if (isPausedByWeekly) {
                    L.push(`  ⏸ <i>${escapeHtml(t('quota.bucket_paused_weekly'))}</i>`);
                    continue;
                }

                const frac = Math.max(0, Math.min(1, bucket.remaining_fraction));
                const rawPct = frac * 100;
                const isExhausted = frac <= 0;
                const isSubOnePct = !isExhausted && rawPct < 1;
                const pctDisplay = isSubOnePct ? '&lt;1%' : `${Math.round(rawPct)}%`;

                const filled = isExhausted ? 0 : Math.min(8, Math.max(0, Math.round(frac * 8)));
                const bar = '█'.repeat(filled) + '░'.repeat(8 - filled);
                const displayNumPct = Math.round(rawPct);
                const statusDot = isExhausted || displayNumPct < 15
                    ? '🔴'
                    : (displayNumPct < 50 ? '🟡' : '🟢');

                let line = `  ${statusDot} <code>${bar}</code>  <b>${pctDisplay}</b>`;
                if (isExhausted) {
                    line += escapeHtml(t('quota.empty'));
                }

                const resetRel = formatRelativeReset(bucket.reset_time, t, nowMs);
                if (resetRel) {
                    line += ` · ⏳ ${escapeHtml(resetRel)}`;
                }
                L.push(line);
            }
        });

        if (typeof quotaData.banked_resets === 'number' && quotaData.banked_resets > 0) {
            L.push('');
            L.push(t('quota.banked_resets', { count: quotaData.banked_resets }));
        }
    } else if (trackedModels.length > 0) {
        L.push('');
        L.push(t('quota.model_quota_title'));
        L.push('━'.repeat(22));

        for (const [modelId, info] of trackedModels) {
            const label = escapeHtml(info.displayName || modelId);
            const star = info.recommended ? ' ⭐' : '';
            const isUnlimited = info.unlimited === true || info.quotaInfo === null;

            if (isUnlimited) {
                L.push(`• <b>${label}</b>${star} — ${t('quota.unlimited')}`);
                continue;
            }

            const frac = extractRemainingFraction(info.quotaInfo || info);
            const rawPct = frac * 100;
            const isExhausted = frac <= 0;
            const isSubOnePct = !isExhausted && rawPct < 1;
            const pctDisplay = isSubOnePct ? '&lt;1%' : `${Math.round(rawPct)}%`;
            const filled = isExhausted ? 0 : Math.min(8, Math.max(0, Math.round(frac * 8)));
            const bar = '█'.repeat(filled) + '░'.repeat(8 - filled);
            const statusDot = isExhausted || rawPct < 15
                ? '🔴'
                : (rawPct < 50 ? '🟡' : '🟢');

            let barLine = `  ${statusDot} <code>${bar}</code>  <b>${pctDisplay}</b>`;
            if (isExhausted) {
                barLine += escapeHtml(t('quota.empty'));
            }
            const resetRel = formatRelativeReset(info.quotaInfo?.resetTime, t, nowMs);
            if (resetRel) {
                barLine += ` · ⏳ ${escapeHtml(resetRel)}`;
            }

            L.push(`• <b>${label}</b>${star}`);
            L.push(barLine);
        }
    } else if (quotaData._unlimited) {
        L.push('');
        L.push(t('quota.model_access_title'));
        L.push('━'.repeat(22));
        L.push(t('quota.unlimited'));
        L.push(t('quota.unlimited_desc'));
    } else {
        L.push('');
        L.push(t('quota.no_data'));
    }

    // ── Footer (Token status for saved OAuth accounts + live timestamp) ──
    const showTokenFooter = account && account.token && options.showTokenStatus !== false;
    const nowDate = new Date(nowMs);
    const timeStr = [
        String(nowDate.getHours()).padStart(2, '0'),
        String(nowDate.getMinutes()).padStart(2, '0'),
        String(nowDate.getSeconds()).padStart(2, '0'),
    ].join(':');

    L.push('');
    L.push('━'.repeat(22));

    if (showTokenFooter) {
        const hasRefreshToken = Boolean(account.token?.refresh_token);
        const nowSec = Math.floor(nowMs / 1000);
        const expiresAt = account.token?.expiry_timestamp || 0;

        let tokenStatus;
        if (hasRefreshToken) {
            tokenStatus = t('quota.token_status_active');
        } else if (expiresAt === 0) {
            tokenStatus = t('quota.token_status_unknown');
        } else {
            const minsLeft = Math.max(0, Math.round((expiresAt - nowSec) / 60));
            tokenStatus = minsLeft > 30
                ? t('quota.token_status_valid', { mins: minsLeft })
                : (minsLeft > 5
                    ? t('quota.token_status_expiring', { mins: minsLeft })
                    : t('quota.token_status_expired'));
        }
        L.push(`🔑 ${tokenStatus}`);
    }

    L.push(t('quota.updated_at', { time: timeStr }));

    return L.join('\n');
}

module.exports = {
    escapeHtml,
    normalizeResetTime,
    extractRemainingFraction,
    normalizeQuotaGroups,
    extractCreditsInfo,
    formatRelativeReset,
    selectFallbackModels,
    formatQuotaCardHtml,
    TRACKED_MODEL_RE,
};

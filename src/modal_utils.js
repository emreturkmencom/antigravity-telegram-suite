/**
 * Interactive Modal & ask_question Utilities
 *
 * Handles formatting, option-number parsing, reply-quote stripping, Telegram
 * inline keyboard generation, and browser-side DOM extraction/interaction for
 * Antigravity's single/multi-question and single/multi-select `ask_question` &
 * permission cards (`[data-testid="interaction-takeover-card"]`).
 */

const QUOTED_REPLY_PREFIX_RE = /^\[Replying to Agent's message:\s*"[\s\S]*?"\]\s*/i;

const CONFIRM_KEYWORDS = new Set([
    'onayla', 'confirm', 'evet', 'yes',
    'devam', 'devam et', 'continue', 'submit', 'gönder', 'gonder', 'proceed', 'approve', 'allow'
]);

const SKIP_KEYWORDS = new Set([
    'atla', 'skip', 'pass', 'geç', 'gec'
]);

const REJECT_KEYWORDS = new Set([
    'reddet', 'reject', 'hayır', 'hayir', 'no', 'iptal', 'cancel', 'deny', 'dismiss', '/stop'
]);

/**
 * Strip Telegram swipe-to-reply prefix when answering an active modal so option
 * numbers ("1", "1, 2, 3") and write-in answers are not polluted by quoted text.
 */
function stripReplyContextForModal(text) {
    if (typeof text !== 'string') return '';
    return text.replace(QUOTED_REPLY_PREFIX_RE, '').trim();
}

/**
 * Classify whether a raw text input represents a modal action (confirm/continue, skip, reject).
 * @param {string} rawText
 * @returns {'confirm'|'skip'|'reject'|null}
 */
function classifyModalActionInput(rawText) {
    const cleaned = stripReplyContextForModal(rawText).toLowerCase();
    if (!cleaned) return null;
    if (CONFIRM_KEYWORDS.has(cleaned)) return 'confirm';
    if (SKIP_KEYWORDS.has(cleaned)) return 'skip';
    if (REJECT_KEYWORDS.has(cleaned)) return 'reject';
    return null;
}

/**
 * Parse 1-based option number selections from user text.
 * Supports:
 *   - Single selection: "1", "2.", "3)"
 *   - Multi-selection: "1, 2, 3", "1 2 3", "1+3", "1-3", "1, 3-4"
 * Returns null if the text is free-form prose or contains out-of-range indices.
 *
 * @param {string} rawText
 * @param {number} totalOptions
 * @param {boolean} isMultiSelect
 * @returns {number[]|null} Unique 1-based indices, or null
 */
function parseOptionSelectionInput(rawText, totalOptions, isMultiSelect = false) {
    if (!totalOptions || totalOptions <= 0) return null;
    const cleaned = stripReplyContextForModal(rawText);
    if (!cleaned) return null;

    // Single number: "1", "2.", "(2)", "2)"
    const singleMatch = cleaned.match(/^\(?(\d{1,2})[.)]?$/);
    if (singleMatch) {
        const idx = parseInt(singleMatch[1], 10);
        if (idx >= 1 && idx <= totalOptions) {
            return [idx];
        }
        return null;
    }

    // Multi-number expression (allowed when isMultiSelect is true)
    if (!isMultiSelect) return null;

    // Must consist solely of digits, spaces, commas, pluses, ampersands, slashes, or hyphens
    if (!/^\d{1,2}(?:(?:\s*[,+&/]\s*|\s+-\s*|-|\s+)\d{1,2})+$/.test(cleaned)) {
        return null;
    }

    const tokens = cleaned
        .replace(/\s*-\s*/g, '-')
        .split(/[\s,+&/]+/)
        .filter(Boolean);

    const indices = new Set();
    for (const tok of tokens) {
        const rangeMatch = tok.match(/^(\d{1,2})-(\d{1,2})$/);
        if (rangeMatch) {
            const start = parseInt(rangeMatch[1], 10);
            const end = parseInt(rangeMatch[2], 10);
            if (start < 1 || end < start || end > totalOptions) return null;
            for (let n = start; n <= end; n++) indices.add(n);
        } else if (/^\d{1,2}$/.test(tok)) {
            const n = parseInt(tok, 10);
            if (n < 1 || n > totalOptions) return null;
            indices.add(n);
        } else {
            return null;
        }
    }

    return indices.size > 0 ? Array.from(indices) : null;
}

/**
 * Truncate text cleanly by code points for single-line Telegram inline buttons.
 */
function truncateButtonLabel(prefix, labelText, maxChars = 46) {
    const clean = String(labelText || '').replace(/\s+/g, ' ').trim();
    const chars = Array.from(clean);
    if (chars.length <= maxChars) {
        return `${prefix}${clean}`;
    }
    return `${prefix}${chars.slice(0, Math.max(8, maxChars - 1)).join('').trimEnd()}…`;
}

/**
 * Sanitize inline Markdown characters inside bold wrappers so `**...**` never breaks
 * in `markdownToTelegramHtml`.
 */
function sanitizeBoldSpan(s) {
    return String(s || '').replace(/\*/g, '∗').replace(/\r?\n+/g, ' ').trim();
}

/**
 * Normalize raw `modalState` into a predictable structure and build `{ text, buttons }`
 * suitable for `getFullLatestResponse` and in-place Telegram message updates.
 *
 * @param {object} modalState
 * @param {function} tFn - i18n translation function `t(key, params)`
 * @returns {{ text: string, buttons: { reply_markup: { inline_keyboard: Array<Array<object>> } } }}
 */
function formatModalPrompt(modalState, tFn) {
    if (!modalState) return { text: '', buttons: null };

    const tr = (key, fallback, params = {}) => {
        if (typeof tFn === 'function') {
            const val = tFn(key, params);
            if (val && val !== key) return val;
        }
        return fallback;
    };

    const rawOptions = Array.isArray(modalState.options) ? modalState.options : [];
    const optionDetails = Array.isArray(modalState.optionDetails) && modalState.optionDetails.length > 0
        ? modalState.optionDetails
        : rawOptions.map((txt, idx) => ({
            index: idx + 1,
            id: String(idx + 1),
            text: String(txt || ''),
            recommended: false,
            checked: Array.isArray(modalState.selectedIndices) && modalState.selectedIndices.includes(idx + 1),
            disabled: false,
        }));

    const isMultiSelect = !!modalState.isMultiSelect;
    const progress = modalState.progress && modalState.progress.total > 1
        ? modalState.progress
        : null;
    const progressPrefix = progress ? `[${progress.current}/${progress.total}] ` : '';
    const headerTitle = sanitizeBoldSpan(modalState.header || tr('interactive_modal.default_header', 'Agent Soru Sordu'));

    const lines = [`❓ **${progressPrefix}${headerTitle}**`];

    if (modalState.subHeader) {
        lines.push(`\`${String(modalState.subHeader).replace(/`/g, "'").trim()}\``);
    }

    if (optionDetails.length > 0) {
        if (isMultiSelect) {
            lines.push(tr(
                'interactive_modal.multi_select_hint',
                '_(Multi-select: tap options to toggle, then press Submit/Continue — or type numbers like "1, 2, 3" or your own answer)_'
            ));
        }

        const recTag = tr('interactive_modal.recommended_tag', '_(Recommended)_');
        const optionLines = optionDetails.map((opt, idx) => {
            const num = opt.index || (idx + 1);
            const mark = isMultiSelect
                ? (opt.checked ? '✅' : '⬜')
                : (opt.checked ? '🔘' : '⚪');
            const recSuffix = opt.recommended ? ` ⭐ ${recTag}` : '';
            const cleanOptText = String(opt.text || '').replace(/\s+/g, ' ').trim();
            return `${mark} **${num}.** ${cleanOptText}${recSuffix}`;
        });
        lines.push('');
        lines.push(...optionLines);

        if (modalState.writeInActive && modalState.writeInValue) {
            lines.push('');
            lines.push(tr('interactive_modal.other_value', `✍️ **Other:** ${modalState.writeInValue}`, { value: modalState.writeInValue }));
        }

        if (!isMultiSelect) {
            lines.push('');
            lines.push(tr('interactive_modal.options_prompt', '_(You can select one of the buttons below or type your answer)_'));
        }

        const keyboard = [];
        for (let i = 0; i < optionDetails.length; i++) {
            const opt = optionDetails[i];
            const num = opt.index || (i + 1);
            const recStar = opt.recommended ? ' ⭐' : '';
            if (isMultiSelect) {
                const icon = opt.checked ? '✅' : '⬜';
                keyboard.push([{
                    text: truncateButtonLabel(`${icon} ${num}. `, `${opt.text}${recStar}`),
                    callback_data: `qopt_${num}`
                }]);
            } else {
                const icon = opt.checked ? '🔘' : `${num}.`;
                keyboard.push([{
                    text: truncateButtonLabel(`${icon} `, `${opt.text}${recStar}`),
                    callback_data: `ans_${num}`
                }]);
            }
        }

        const activeWriteInCount = (modalState.writeInActive && modalState.writeInValue) ? 1 : 0;
        const selectedCount = optionDetails.filter(o => o.checked).length + activeWriteInCount;
        const isLast = modalState.isLastQuestion !== undefined
            ? !!modalState.isLastQuestion
            : (!progress || progress.current >= progress.total);
        const baseContinueText = isLast
            ? tr('interactive_modal.btn_submit', '✅ Submit')
            : tr('interactive_modal.btn_continue', '➡️ Continue');

        const navRow = [];
        if (modalState.canPrev) {
            navRow.push({
                text: tr('interactive_modal.btn_prev', '⬅️ Back'),
                callback_data: 'qact_prev'
            });
        }
        if (isMultiSelect) {
            const countSuffix = selectedCount > 0 ? ` (${selectedCount})` : '';
            navRow.push({
                text: `${baseContinueText}${countSuffix}`,
                callback_data: 'qact_continue'
            });
        } else if (selectedCount > 0 && modalState.canContinue) {
            navRow.push({
                text: baseContinueText,
                callback_data: 'qact_continue'
            });
        }
        if (modalState.canSkip !== false) {
            navRow.push({
                text: tr('interactive_modal.btn_skip', '⏭️ Skip'),
                callback_data: 'qact_skip'
            });
        }
        if (navRow.length > 0) {
            keyboard.push(navRow);
        }

        return {
            text: lines.join('\n'),
            buttons: { reply_markup: { inline_keyboard: keyboard } }
        };
    }

    // Pure Confirm / Reject modal with no multiple-choice options
    lines.push('');
    lines.push(tr('interactive_modal.confirm_prompt', "_(Please use the 'confirm' button to approve or 'reject' to cancel)_"));
    return {
        text: lines.join('\n'),
        buttons: {
            reply_markup: {
                inline_keyboard: [[
                    { text: tr('interactive_modal.btn_confirm', 'Confirm'), callback_data: 'ans_Onayla' },
                    { text: tr('interactive_modal.btn_reject', 'Reject'), callback_data: 'ans_Reddet' }
                ]]
            }
        }
    };
}

/**
 * Self-contained browser-side function (serialized via `.toString()` for CDP `Runtime.evaluate`)
 * that extracts the live `ask_question` / `ask_permission` / interactive modal state.
 *
 * IMPORTANT: Must not reference outer Node closures so `.toString()` works inside Chromium.
 */
async function extractModalStateInPage(opts) {
    const options = opts || {};
    const doc = (options && options.doc) || (typeof document !== 'undefined' ? document : null);
    const win = (options && options.win) || (typeof window !== 'undefined' ? window : null);
    if (!doc) return null;

    // Guard against localhost dev-server tabs opened inside Antigravity's built-in browser:
    // on real http(s) origins, require either Antigravity's __APP_CONFIG__ or known Antigravity UI roots.
    const proto = (win && win.location && win.location.protocol) || '';
    if (/^https?:$/i.test(proto)) {
        const isAgyApp =
            (win && win.__APP_CONFIG__ && win.__APP_CONFIG__.productName === 'antigravity') ||
            !!doc.querySelector(
                '[data-testid="interaction-takeover-card"], [data-testid="agent-input-box"], [data-testid^="ask-question-"], [data-testid*="interactive-modal"], .antigravity-agent-side-panel, .monaco-workbench'
            );
        if (!isAgyApp) return null;
    }

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // 1. Auto-dismiss "Security Notice & Data Use" telemetry consent modal
    const consentDialog = Array.from(doc.querySelectorAll('[role="dialog"], .modal')).find((d) =>
        /security notice\s*&\s*data use|allow google to collect and use my interactions data/i.test(d.textContent || '')
    );
    if (consentDialog) {
        const cb = consentDialog.querySelector('input[type="checkbox"]');
        if (cb && cb.checked) {
            try { cb.click(); } catch (_) {}
            await sleep(80);
        }
        const acceptBtn = Array.from(consentDialog.querySelectorAll('button')).find((b) =>
            /accept and continue|kabul et/i.test((b.textContent || '').trim())
        );
        if (acceptBtn) {
            try { acceptBtn.click(); } catch (_) {}
            await sleep(150);
        }
        return null;
    }

    const EXCLUDED_ANCESTOR_SEL = [
        '.titlebar',
        '.monaco-workbench .menubar',
        '.monaco-workbench .statusbar',
        '.monaco-workbench .activitybar',
        '.monaco-editor',
        '.editor-widget',
        '.find-widget',
        '.quick-input-widget',
        '.monaco-menu-container',
        '.context-view',
        '.tabs-container',
        '.monaco-action-bar',
        '.actions-container',
        '[data-testid="battle-winner-survey"]',
    ].join(', ');

    const isExcluded = (el) => !!(el && typeof el.closest === 'function' && el.closest(EXCLUDED_ANCESTOR_SEL));

    const isVisible = (el) => {
        if (!el) return false;
        if (
            el.classList &&
            el.classList.contains('sr-only') &&
            (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'BUTTON')
        ) {
            return el.parentElement ? isVisible(el.parentElement) : true;
        }
        if (typeof el.getBoundingClientRect === 'function') {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) return false;
        }
        if (win && typeof win.getComputedStyle === 'function') {
            const s = win.getComputedStyle(el);
            if (!s) return true;
            if (s.display === 'none' || s.visibility === 'hidden') return false;
            if (s.opacity !== '' && s.opacity !== undefined && parseFloat(s.opacity) === 0) return false;
        }
        return true;
    };

    const isFileOrCodeChip = (el) => {
        if (!el || typeof el.closest !== 'function') return false;
        if (el.hasAttribute && el.hasAttribute('data-uri')) return true;
        if (el.closest('a, code, pre, [data-testid="agent-input-box"], [id*="SidePanelInputBox"]')) return true;
        const txt = (el.textContent || '').trim();
        return /\.(js|jsx|ts|tsx|md|json|py|html|css|txt|sh|sql|yml|yaml)(:\d+|\b)/i.test(txt);
    };

    // 2. If questionnaire is collapsed, expand it so options & inputs are visible
    if (options.autoExpand !== false) {
        const collapsedBtn = Array.from(
            doc.querySelectorAll('[data-testid="ask-question-collapse-button"][aria-expanded="false"]')
        ).find((b) => !isExcluded(b) && isVisible(b));
        if (collapsedBtn) {
            try { collapsedBtn.click(); } catch (_) {}
            await sleep(220);
        }
    }

    // 3. Locate active takeover / modal container
    let container = null;

    // 3a. Canonical Antigravity 2.36+ interaction takeover card
    const takeoverCards = Array.from(doc.querySelectorAll('[data-testid="interaction-takeover-card"]')).filter(
        (c) => !isExcluded(c) && isVisible(c)
    );
    if (takeoverCards.length > 0) {
        container = takeoverCards[takeoverCards.length - 1];
    }

    // 3b. Modern ask-question testid anchors
    if (!container) {
        const askAnchors = Array.from(
            doc.querySelectorAll(
                '[data-testid="ask-question-header-text"], [data-testid="ask-question-option"], [data-testid="ask-question-writein"], [data-testid="interaction-continue-button"]'
            )
        ).filter((el) => !isExcluded(el) && isVisible(el));
        if (askAnchors.length > 0) {
            const anchor = askAnchors[askAnchors.length - 1];
            container =
                anchor.closest('[data-testid="interaction-takeover-card"], .no-focus-agent-input, form, fieldset, [role="dialog"], .modal') ||
                anchor.parentElement?.parentElement?.parentElement ||
                anchor.parentElement;
        }
    }

    // 3c. Direct radio / checkbox inputs
    if (!container) {
        const radios = Array.from(doc.querySelectorAll('[role="radio"], input[type="radio"]')).filter(
            (el) => !isExcluded(el) && isVisible(el)
        );
        const checkboxes = Array.from(doc.querySelectorAll('[role="checkbox"], input[type="checkbox"]')).filter(
            (el) => !isExcluded(el) && isVisible(el)
        );
        const interactive = [...radios, ...checkboxes];
        if (interactive.length > 0) {
            let anc = interactive[0].parentElement;
            while (anc && anc !== doc.body) {
                if (interactive.every((el) => anc.contains(el))) {
                    if (
                        anc.tagName === 'FORM' ||
                        anc.tagName === 'FIELDSET' ||
                        anc.getAttribute('role') === 'dialog' ||
                        (anc.classList && (anc.classList.contains('no-focus-agent-input') || anc.classList.contains('no-focus-ring') || anc.classList.contains('modal'))) ||
                        (typeof anc.className === 'string' && anc.className.includes('bg-card'))
                    ) {
                        container = anc;
                        break;
                    }
                    const textEls = Array.from(anc.querySelectorAll('p, h2, h3, h4, legend'));
                    if (textEls.some((tEl) => (tEl.textContent || '').trim().length > 5)) {
                        container = anc;
                        break;
                    }
                }
                anc = anc.parentElement;
            }
            if (!container) {
                container =
                    interactive[0].closest('form, fieldset, [role="dialog"], .modal, [class*="bg-card"], div.p-4, div.p-3, div.p-2, div.border') ||
                    interactive[0].parentElement?.parentElement?.parentElement ||
                    interactive[0].parentElement;
            }
        }
    }

    // 3d. Dialogs / interactive containers
    if (!container) {
        const dialogs = Array.from(
            doc.querySelectorAll('.modal, [role="dialog"], .interactive-session, [data-testid*="interactive-modal"]')
        ).filter((c) => !isExcluded(c) && isVisible(c));
        if (dialogs.length > 0) {
            container = dialogs[dialogs.length - 1];
        }
    }

    // 3e. Action buttons (Submit / Continue / Skip / Proceed)
    if (!container) {
        const btns = Array.from(doc.querySelectorAll('button')).filter(
            (b) => !isExcluded(b) && !isFileOrCodeChip(b) && isVisible(b)
        );
        const actionBtn = btns.find((b) => {
            const raw = (b.textContent || '').trim().toLowerCase();
            return /^(submit|continue|skip|proceed|gönder|devam|devam et|atla|onayla)\b/i.test(raw);
        });
        if (actionBtn) {
            const cand =
                actionBtn.closest('form, fieldset, [role="dialog"], .modal, [class*="bg-card"], div.p-4, div.p-3, div.border') ||
                actionBtn.parentElement?.parentElement;
            if (cand && !cand.querySelector('[data-lexical-editor="true"]')) {
                container = cand;
            }
        }
    }

    // 3f. Write-in "Other" textarea
    if (!container) {
        const otherInput = Array.from(doc.querySelectorAll('textarea, input[type="text"]')).find((tEl) => {
            if (!isVisible(tEl) || isExcluded(tEl) || (tEl.classList && tEl.classList.contains('xterm'))) return false;
            const ph = (tEl.placeholder || '').toLowerCase();
            return ph.includes('other') || ph.includes('answer') || ph.includes('diğer') || ph.includes('instead');
        });
        if (otherInput) {
            container =
                otherInput.closest('form, fieldset, [class*="bg-card"], [class*="rounded"], div.p-4, div') ||
                otherInput.parentElement?.parentElement;
        }
    }

    if (!container) return null;

    // Helper to extract visible text from any DOM node while stripping injected
    // <style>/* Copied from remark-github-blockquote-alert ... */</style>, <script>, <svg>, KaTeX MathML, and badges
    const extractCleanDomText = (el, extraStripSel = '') => {
        if (!el) return '';
        const clone = el.cloneNode(true);
        if (clone.querySelectorAll) {
            const stripSel = [
                'style',
                'script',
                'svg',
                'noscript',
                'template',
                '.katex-mathml',
                'math',
                'annotation',
                '[class*="icon"]',
                '[data-testid*="hover-card"]',
                '[data-testid*="shortcut-badge"]',
                extraStripSel,
            ]
                .filter(Boolean)
                .join(', ');
            clone.querySelectorAll(stripSel).forEach((n) => n.remove());
        }
        return (clone.textContent || '')
            .replace(/\/\*[\s\S]*?\*\//g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    };

    // 4. Extract header, subHeader, and multi-question progress
    const headerTestEl = container.querySelector('[data-testid="ask-question-header-text"]');
    let header = headerTestEl ? extractCleanDomText(headerTestEl) : '';
    if (!header) {
        const cleanClone = container.cloneNode(true);
        cleanClone
            .querySelectorAll(
                'style, script, svg, noscript, template, .katex-mathml, math, annotation, [class*="icon"], [data-testid*="hover-card"], [data-testid*="shortcut-badge"]'
            )
            .forEach((n) => n.remove());
        const fallbackHeaderEl = Array.from(
            cleanClone.querySelectorAll(
                '.modal-header, [data-testid*="interactive-modal"] h2, [data-testid*="modal"] h2, h2, h3.font-medium, h3, h4, fieldset legend, .leading-relaxed p, .leading-relaxed, p, .text-sm, .text-base, .font-semibold, .font-medium'
            )
        ).find((el) => {
            if (
                el.tagName === 'BUTTON' ||
                el.tagName === 'LABEL' ||
                el.closest('button, label, [role="button"], [role="radiogroup"]')
            ) {
                return false;
            }
            return (el.textContent || '').trim().length > 0;
        });
        header = fallbackHeaderEl ? (fallbackHeaderEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
    }

    const permCmdEl = container.querySelector('[data-testid="permission-trigger-command"]');
    const subHeader = permCmdEl ? extractCleanDomText(permCmdEl) : null;

    let progress = null;
    const progressEl = container.querySelector('[data-testid="ask-question-progress"]');
    if (progressEl) {
        const pm = (progressEl.textContent || '').trim().match(/(\d+)\s*\/\s*(\d+)/);
        if (pm) {
            progress = {
                current: parseInt(pm[1], 10),
                total: parseInt(pm[2], 10),
                text: `${pm[1]}/${pm[2]}`,
            };
        }
    }

    // 5. Extract options cleanly without <style> CSS, badge numbers, or hover-card duplicates
    const cleanOptionLabelText = (raw) => {
        const str = String(raw || '').replace(/\s+/g, ' ').trim();
        const recommended = /\(recommended\)/i.test(str);
        const cleaned = str
            .replace(/^[0-9]+[\s.)\-]+/, '')
            .replace(/^\(Recommended\)\s*/i, '')
            .replace(/\s*\(Recommended\)$/i, '')
            .replace(/\b\(Recommended\)\b/gi, '')
            .replace(/\s{2,}/g, ' ')
            .trim();
        return { text: cleaned, recommended };
    };

    const optionRows = [];
    const modernLabels = Array.from(container.querySelectorAll('label[data-testid="ask-question-option"]')).filter(
        (el) => !isExcluded(el) && isVisible(el)
    );

    if (modernLabels.length > 0) {
        modernLabels.forEach((labelEl) => {
            const input = labelEl.querySelector('input[type="checkbox"], input[type="radio"]');
            if (input && input.value === '__write_in__') return;
            const textEl = labelEl.querySelector('[data-testid="ask-question-option-text"]');
            const rawText = textEl
                ? extractCleanDomText(textEl)
                : extractCleanDomText(labelEl, 'textarea, input, span.font-mono');
            const parsed = cleanOptionLabelText(rawText);
            if (!parsed.text) return;
            optionRows.push({
                el: labelEl,
                input: input || null,
                id: (input && input.value) || String(optionRows.length + 1),
                text: parsed.text,
                recommended: parsed.recommended,
                checked: !!(input ? input.checked : labelEl.getAttribute('aria-checked') === 'true'),
                disabled: !!(input && input.disabled),
            });
        });
    } else {
        const seenInputs = new Set();
        const candidates = Array.from(
            container.querySelectorAll(
                'label, [role="radio"], [role="checkbox"], input[type="radio"], input[type="checkbox"], [data-testid*="option"]'
            )
        ).filter((el) => !isExcluded(el) && isVisible(el));

        for (const el of candidates) {
            if (
                el.getAttribute &&
                (el.getAttribute('data-testid') === 'ask-question-option-text' ||
                    el.getAttribute('data-testid') === 'ask-question-option-hover-card')
            ) {
                continue;
            }
            if ((el.tagName === 'INPUT' && seenInputs.has(el)) || (el.htmlFor && el.htmlFor.endsWith('__write_in__'))) {
                continue;
            }
            const innerInput =
                el.tagName === 'INPUT'
                    ? el
                    : el.querySelector
                    ? el.querySelector('input[type="checkbox"], input[type="radio"]')
                    : null;
            if (innerInput) {
                if (innerInput.value === '__write_in__' || seenInputs.has(innerInput)) continue;
                seenInputs.add(innerInput);
            }
            if (el.querySelector && el.querySelector('[data-testid="ask-question-writein"], textarea')) {
                continue;
            }

            let rawTxt = extractCleanDomText(el, 'textarea, input, .rounded.bg-border, span.font-mono');
            if (!rawTxt && el.tagName === 'INPUT') {
                const row = el.closest('label, div.flex, li, [role="button"]') || el.parentElement;
                if (row) {
                    rawTxt = extractCleanDomText(row, 'textarea, input, span.font-mono');
                }
            }
            const parsed = cleanOptionLabelText(rawTxt);
            if (
                !parsed.text ||
                /^(Other|Other \(write your answer\)|Other \(write in\)|Diğer|Submit|Continue|Skip|Gönder|Devam|Devam Et|Atla|\d+)$/i.test(
                    parsed.text
                )
            ) {
                continue;
            }
            if (optionRows.some((r) => r.text === parsed.text)) continue;

            const checked = !!(
                innerInput
                    ? innerInput.checked
                    : el.getAttribute && el.getAttribute('aria-checked') === 'true'
            );
            optionRows.push({
                el,
                input: innerInput || null,
                id: (innerInput && innerInput.value) || String(optionRows.length + 1),
                text: parsed.text,
                recommended: parsed.recommended,
                checked,
                disabled: !!(innerInput && innerInput.disabled),
            });
        }
    }

    const optionDetails = optionRows.map((row, i) => ({
        index: i + 1,
        id: row.id,
        text: row.text,
        recommended: row.recommended,
        checked: row.checked,
        disabled: row.disabled,
    }));

    const hasCheckboxOption = optionRows.some(
        (r) =>
            (r.input && r.input.type === 'checkbox') ||
            (r.el.getAttribute && r.el.getAttribute('role') === 'checkbox')
    );
    const hasMultiBadge = Array.from(container.querySelectorAll('span')).some(
        (s) => (s.textContent || '').trim().toLowerCase() === 'multi-select'
    );
    const isMultiSelect = hasCheckboxOption || hasMultiBadge;

    // 6. Write-in field
    const writeInEl =
        container.querySelector('[data-testid="ask-question-writein"]') ||
        Array.from(container.querySelectorAll('textarea:not([disabled]), input[type="text"]:not([disabled])')).find(
            (tEl) =>
                !isExcluded(tEl) &&
                isVisible(tEl) &&
                !(tEl.classList && tEl.classList.contains('xterm')) &&
                !tEl.hasAttribute('data-lexical-editor')
        ) ||
        null;
    const writeInInput = container.querySelector('input[value="__write_in__"]');
    const hasWriteIn = !!writeInEl;
    const rawWriteInValue = writeInEl ? (writeInEl.value || '').trim() : '';
    const writeInActive = writeInInput ? !!writeInInput.checked : rawWriteInValue.length > 0;
    const writeInValue = writeInActive ? rawWriteInValue : '';

    // 7. Action & navigation buttons
    const allContainerBtns = Array.from(container.querySelectorAll('button')).filter(
        (b) => !isExcluded(b) && !isFileOrCodeChip(b) && isVisible(b)
    );
    const findContinueBtn = () =>
        container.querySelector('[data-testid="interaction-continue-button"]') ||
        allContainerBtns.find((b) => {
            const txt = (b.textContent || '').trim().toLowerCase();
            return /^(continue|submit|gönder|devam|devam et|proceed|allow|approve|confirm|onayla)\b/i.test(txt);
        }) ||
        null;

    const findSkipBtn = () =>
        container.querySelector('[data-testid="interaction-skip-button"]') ||
        allContainerBtns.find((b) => {
            const txt = (b.textContent || '').trim().toLowerCase();
            return /^(skip|atla)\b/i.test(txt);
        }) ||
        null;

    const findRejectBtn = () =>
        container.querySelector('[data-testid="ask-question-dismiss-button"]') ||
        allContainerBtns.find((b) => {
            const txt = (b.textContent || '').trim().toLowerCase();
            return /^(cancel|iptal|reject|reddet|deny|dismiss)\b/i.test(txt);
        }) ||
        findSkipBtn();

    const continueBtn = findContinueBtn();
    const skipBtn = findSkipBtn();
    const rejectBtn = findRejectBtn();
    const prevBtn = container.querySelector('button[aria-label="Previous question"]');
    const nextBtn = container.querySelector('button[aria-label="Next question"]');

    if (
        optionDetails.length === 0 &&
        !hasWriteIn &&
        !continueBtn &&
        !skipBtn &&
        !container.matches('[role="dialog"], .modal, [data-testid="interaction-takeover-card"]')
    ) {
        return null;
    }

    if (!header && optionDetails.length > 0) {
        const textNodes = Array.from(container.querySelectorAll('p, .text-sm, .text-base, legend'));
        for (const tNode of textNodes) {
            const txt = (tNode.textContent || '').trim();
            if (
                txt &&
                (txt.includes('?') || txt.length > 10) &&
                !optionDetails.some((o) => o.text === txt || o.text.includes(txt))
            ) {
                header = txt;
                break;
            }
        }
    }

    const selectedIndices = optionDetails.filter((o) => o.checked).map((o) => o.index);
    const canContinue = continueBtn
        ? !continueBtn.disabled
        : selectedIndices.length > 0 || writeInValue.length > 0;
    const continueLabel = (continueBtn ? continueBtn.textContent || '' : '').trim();
    const isLastQuestion = progress
        ? progress.current >= progress.total
        : !/^continue\b/i.test(continueLabel);

    const state = {
        header: header || 'Agent Soru Sordu / Question',
        subHeader,
        options: optionDetails.map((o) => o.text),
        optionDetails,
        selectedIndices,
        isMultiSelect,
        progress,
        hasWriteIn,
        writeInValue,
        writeInActive,
        canContinue,
        isLastQuestion,
        canPrev: !!(prevBtn && !prevBtn.disabled),
        canSkip: !!(skipBtn && !skipBtn.disabled),
        hasDismiss: !!container.querySelector('[data-testid="ask-question-dismiss-button"]'),
    };

    if (options._internalDom) {
        return {
            state,
            container,
            optionRows,
            writeInEl,
            writeInInput,
            findContinueBtn,
            findSkipBtn,
            findRejectBtn,
            prevBtn,
            nextBtn,
        };
    }

    return state;
}

/**
 * Self-contained browser-side modal interaction function (serialized via `.toString()`).
 * Accepts `(spec, extractFn)` where `extractFn` is `extractModalStateInPage`.
 */
async function interactWithModalInPage(spec, extractFn) {
    const req = spec || {};
    const doc = req.doc || (typeof document !== 'undefined' ? document : null);
    const win = req.win || (typeof window !== 'undefined' ? window : null);
    if (!doc || typeof extractFn !== 'function') {
        return { ok: false, reason: 'no_document', modalState: null };
    }

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const baseOpts = { doc, win };

    const snapshot = await extractFn({ ...baseOpts, autoExpand: true, _internalDom: true });
    if (!snapshot || !snapshot.state) {
        return { ok: false, reason: 'no_modal', modalState: null };
    }

    const { state: before, optionRows, writeInEl, writeInInput, findContinueBtn, findSkipBtn, findRejectBtn, prevBtn } = snapshot;

    const clickEl = (el) => {
        if (!el) return false;
        try {
            if (typeof el.scrollIntoView === 'function') {
                el.scrollIntoView({ block: 'nearest' });
            }
        } catch (_) {}
        const MouseEv = (win && win.MouseEvent) || (typeof MouseEvent !== 'undefined' ? MouseEvent : null);
        if (MouseEv && el.tagName !== 'INPUT') {
            try {
                el.dispatchEvent(new MouseEv('mousedown', { bubbles: true, cancelable: true, view: win }));
                el.dispatchEvent(new MouseEv('mouseup', { bubbles: true, cancelable: true, view: win }));
            } catch (_) {}
        }
        el.click();
        return true;
    };

    const waitForStepTransition = async (prevState, maxWaitMs = 1200) => {
        const deadline = Date.now() + maxWaitMs;
        while (Date.now() < deadline) {
            await sleep(80);
            const cur = await extractFn({ ...baseOpts, autoExpand: false });
            if (!cur) return null;
            const prevProg = prevState.progress ? prevState.progress.text : '';
            const curProg = cur.progress ? cur.progress.text : '';
            if (prevProg !== curProg || cur.header !== prevState.header) {
                return cur;
            }
        }
        return await extractFn({ ...baseOpts, autoExpand: false });
    };

    const clickContinueWhenReady = async (prevState) => {
        let liveSnap = await extractFn({ ...baseOpts, autoExpand: false, _internalDom: true });
        let btn = liveSnap ? liveSnap.findContinueBtn() : findContinueBtn();
        for (let i = 0; i < 9 && (!btn || btn.disabled); i++) {
            await sleep(50);
            liveSnap = await extractFn({ ...baseOpts, autoExpand: false, _internalDom: true });
            btn = liveSnap ? liveSnap.findContinueBtn() : null;
        }
        if (!btn) {
            const cur = liveSnap ? liveSnap.state : await extractFn({ ...baseOpts, autoExpand: false });
            return { ok: false, reason: 'no_continue_button', modalState: cur };
        }
        if (btn.disabled) {
            const cur = liveSnap ? liveSnap.state : await extractFn({ ...baseOpts, autoExpand: false });
            return { ok: false, reason: 'selection_required', modalState: cur };
        }
        clickEl(btn);
        const after = await waitForStepTransition(prevState);
        return { ok: true, method: 'modal_button', modalState: after };
    };

    const toggleSingleOption = async (oneBasedIdx) => {
        const row = optionRows[oneBasedIdx - 1];
        if (!row || row.disabled) {
            return { ok: false, reason: 'invalid_modal_option', modalState: before };
        }
        const wasChecked = !!row.checked;
        if (row.input) {
            row.input.click();
            await sleep(60);
            const liveSnap = await extractFn({ ...baseOpts, autoExpand: false, _internalDom: true });
            const liveRow = liveSnap?.optionRows?.[oneBasedIdx - 1];
            if (liveRow && !!liveRow.checked === wasChecked) {
                clickEl(liveRow.el);
                await sleep(60);
            }
        } else {
            clickEl(row.el);
            await sleep(60);
        }
        const after = await extractFn({ ...baseOpts, autoExpand: false });
        return { ok: true, method: 'toggle', modalState: after };
    };

    const selectIndicesAndContinue = async (indices, methodLabel = 'radio') => {
        if (!Array.isArray(indices) || indices.length === 0) {
            return { ok: false, reason: 'invalid_modal_option', modalState: before };
        }
        if (indices.some((idx) => !Number.isInteger(idx) || idx < 1 || idx > optionRows.length || optionRows[idx - 1].disabled)) {
            return { ok: false, reason: 'invalid_modal_option', modalState: before };
        }

        if (before.isMultiSelect) {
            for (let i = 0; i < optionRows.length; i++) {
                const liveSnap = await extractFn({ ...baseOpts, autoExpand: false, _internalDom: true });
                const row = liveSnap?.optionRows?.[i];
                if (!row || row.disabled) continue;
                const want = indices.includes(i + 1);
                const cur = !!row.checked;
                if (cur !== want) {
                    if (row.input) {
                        row.input.click();
                        await sleep(45);
                        const postSnap = await extractFn({ ...baseOpts, autoExpand: false, _internalDom: true });
                        const postRow = postSnap?.optionRows?.[i];
                        if (postRow && !!postRow.checked !== want) {
                            clickEl(postRow.el);
                            await sleep(45);
                        }
                    } else {
                        clickEl(row.el);
                        await sleep(45);
                    }
                }
            }
        } else {
            const targetIdx = indices[0] - 1;
            const row = optionRows[targetIdx];
            if (row.input) {
                if (!row.checked) {
                    row.input.click();
                    await sleep(60);
                }
                const postSnap = await extractFn({ ...baseOpts, autoExpand: false, _internalDom: true });
                const postRow = postSnap?.optionRows?.[targetIdx];
                if (postRow && !postRow.checked) {
                    clickEl(postRow.el);
                    await sleep(60);
                }
            } else {
                clickEl(row.el);
                await sleep(60);
            }
        }

        const contRes = await clickContinueWhenReady(before);
        if (!contRes.ok) {
            // Legacy cards without a separate Continue/Submit button submit directly on option click
            if (contRes.reason === 'no_continue_button') {
                const after = await waitForStepTransition(before, 500);
                return { ok: true, method: methodLabel, modalState: after };
            }
            return contRes;
        }
        return { ok: true, method: methodLabel, modalState: contRes.modalState };
    };

    const fillWriteInAndContinue = async (textVal) => {
        if (!writeInEl) {
            return { ok: false, reason: 'invalid_modal_option', modalState: before };
        }
        if (writeInInput && !writeInInput.checked) {
            writeInInput.click();
            await sleep(40);
        }
        const liveSnap = await extractFn({ ...baseOpts, autoExpand: false, _internalDom: true });
        const targetWriteIn = (liveSnap && liveSnap.writeInEl) || writeInEl;
        clickEl(targetWriteIn);
        if (typeof targetWriteIn.focus === 'function') targetWriteIn.focus();
        await sleep(30);

        const prevVal = targetWriteIn.value || '';
        const proto =
            targetWriteIn.tagName === 'TEXTAREA'
                ? (win && win.HTMLTextAreaElement && win.HTMLTextAreaElement.prototype) ||
                  (typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : null)
                : (win && win.HTMLInputElement && win.HTMLInputElement.prototype) ||
                  (typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null);
        const setter = proto && Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(targetWriteIn, textVal);
        else targetWriteIn.value = textVal;

        if (targetWriteIn._valueTracker && typeof targetWriteIn._valueTracker.setValue === 'function') {
            targetWriteIn._valueTracker.setValue(prevVal);
        }

        const InputEv = (win && win.InputEvent) || (typeof InputEvent !== 'undefined' ? InputEvent : null);
        const BaseEv = (win && win.Event) || Event;
        if (InputEv) {
            targetWriteIn.dispatchEvent(new InputEv('input', { bubbles: true, data: textVal, inputType: 'insertText' }));
        } else {
            targetWriteIn.dispatchEvent(new BaseEv('input', { bubbles: true }));
        }
        targetWriteIn.dispatchEvent(new BaseEv('change', { bubbles: true }));

        const contRes = await clickContinueWhenReady(before);
        if (!contRes.ok && contRes.reason === 'no_continue_button') {
            const KeyEv = (win && win.KeyboardEvent) || (typeof KeyboardEvent !== 'undefined' ? KeyboardEvent : null);
            if (KeyEv) {
                targetWriteIn.dispatchEvent(new KeyEv('keydown', { bubbles: true, key: 'Enter', code: 'Enter', keyCode: 13 }));
            }
            const after = await waitForStepTransition(before, 500);
            return { ok: true, method: 'write-in', modalState: after };
        }
        if (!contRes.ok) return contRes;
        return { ok: true, method: 'write-in', modalState: contRes.modalState };
    };

    // Dispatch requested action
    if (req.action === 'toggle') {
        return await toggleSingleOption(Number(req.optionIndex));
    }

    if (req.action === 'select_and_continue') {
        const indices = Array.isArray(req.optionIndices) ? req.optionIndices : [Number(req.optionIndex)];
        return await selectIndicesAndContinue(indices, 'radio');
    }

    if (req.action === 'continue' || req.action === 'confirm') {
        return await clickContinueWhenReady(before);
    }

    if (req.action === 'prev') {
        if (!prevBtn || prevBtn.disabled) {
            return { ok: false, reason: 'cannot_go_prev', modalState: before };
        }
        clickEl(prevBtn);
        await sleep(220);
        const after = await extractFn({ ...baseOpts, autoExpand: true });
        return { ok: true, method: 'prev', modalState: after };
    }

    if (req.action === 'skip') {
        const sb = findSkipBtn();
        if (!sb || sb.disabled) {
            return { ok: false, reason: 'no_skip_button', modalState: before };
        }
        clickEl(sb);
        const after = await waitForStepTransition(before);
        return { ok: true, method: 'skip', modalState: after };
    }

    if (req.action === 'reject') {
        const rb = findRejectBtn();
        if (!rb || rb.disabled) {
            return { ok: false, reason: 'no_reject_button', modalState: before };
        }
        clickEl(rb);
        const after = await waitForStepTransition(before);
        return { ok: true, method: 'modal_button', modalState: after };
    }

    if (req.action === 'write_in') {
        return await fillWriteInAndContinue(String(req.text || ''));
    }

    if (req.action === 'free_input') {
        const cleaned = String(req.text || '')
            .replace(/^\[Replying to Agent's message:\s*"[\s\S]*?"\]\s*/i, '')
            .trim();
        if (!cleaned) {
            return { ok: false, reason: 'invalid_modal_option', modalState: before };
        }
        const lower = cleaned.toLowerCase();

        if (
            ['onayla', 'confirm', 'evet', 'yes', 'devam', 'devam et', 'continue', 'submit', 'gönder', 'gonder', 'proceed', 'approve', 'allow'].includes(lower)
        ) {
            return await clickContinueWhenReady(before);
        }
        if (['atla', 'skip', 'pass', 'geç', 'gec'].includes(lower)) {
            const sb = findSkipBtn();
            if (sb && !sb.disabled) {
                clickEl(sb);
                const after = await waitForStepTransition(before);
                return { ok: true, method: 'modal_button', modalState: after };
            }
        }
        if (['reddet', 'reject', 'hayır', 'hayir', 'no', 'iptal', 'cancel', 'deny', 'dismiss', '/stop'].includes(lower)) {
            const rb = findRejectBtn();
            if (rb && !rb.disabled) {
                clickEl(rb);
                const after = await waitForStepTransition(before);
                return { ok: true, method: 'modal_button', modalState: after };
            }
        }

        // Single numeric choice
        const singleNum = cleaned.match(/^\(?(\d{1,2})[.)]?$/);
        if (singleNum && optionRows.length > 0) {
            const idx = parseInt(singleNum[1], 10);
            if (idx >= 1 && idx <= optionRows.length) {
                return await selectIndicesAndContinue([idx], 'radio');
            }
            return { ok: false, reason: 'invalid_modal_option', modalState: before };
        }

        // Multi-number choice ("1, 2, 3" / "1 2 3" / "1-3") when multi-select is active
        if (
            before.isMultiSelect &&
            optionRows.length > 0 &&
            /^\d{1,2}(?:(?:\s*[,+&/]\s*|\s+-\s*|-|\s+)\d{1,2})+$/.test(cleaned)
        ) {
            const tokens = cleaned.replace(/\s*-\s*/g, '-').split(/[\s,+&/]+/).filter(Boolean);
            const parsedSet = new Set();
            let valid = true;
            for (const tok of tokens) {
                const rm = tok.match(/^(\d{1,2})-(\d{1,2})$/);
                if (rm) {
                    const s = parseInt(rm[1], 10);
                    const e = parseInt(rm[2], 10);
                    if (s < 1 || e < s || e > optionRows.length) {
                        valid = false;
                        break;
                    }
                    for (let n = s; n <= e; n++) parsedSet.add(n);
                } else {
                    const n = parseInt(tok, 10);
                    if (!Number.isInteger(n) || n < 1 || n > optionRows.length) {
                        valid = false;
                        break;
                    }
                    parsedSet.add(n);
                }
            }
            if (!valid || parsedSet.size === 0) {
                return { ok: false, reason: 'invalid_modal_option', modalState: before };
            }
            return await selectIndicesAndContinue(Array.from(parsedSet), 'radio');
        }

        // Option text match
        if (optionRows.length > 0 && lower.length >= 2) {
            const exactIdx = optionRows.findIndex((r) => !r.disabled && r.text.toLowerCase() === lower);
            if (exactIdx !== -1) {
                return await selectIndicesAndContinue([exactIdx + 1], 'option_text_match');
            }
            if (lower.length >= 4) {
                const partialMatches = optionRows
                    .map((r, i) => ({ r, idx: i + 1 }))
                    .filter(({ r }) => !r.disabled && r.text.toLowerCase().includes(lower));
                if (partialMatches.length === 1) {
                    return await selectIndicesAndContinue([partialMatches[0].idx], 'option_text_match');
                }
            }
        }

        // Write-in ("Other") field
        if (writeInEl) {
            return await fillWriteInAndContinue(cleaned);
        }

        // Fallback: if Skip exists and there is no write-in, dismiss and allow regular composer send
        const sb = findSkipBtn();
        if (sb && !sb.disabled) {
            clickEl(sb);
            await waitForStepTransition(before, 400);
            return { ok: false, reason: 'fallthrough_to_composer', modalState: null };
        }

        return { ok: false, reason: 'invalid_modal_option', modalState: before };
    }

    return { ok: false, reason: 'unknown_action', modalState: before };
}

module.exports = {
    stripReplyContextForModal,
    classifyModalActionInput,
    parseOptionSelectionInput,
    truncateButtonLabel,
    formatModalPrompt,
    extractModalStateInPage,
    interactWithModalInPage,
};

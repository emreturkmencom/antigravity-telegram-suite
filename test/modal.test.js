const assert = require('assert');
const { JSDOM } = require('jsdom');
const { loadLocale, t } = require('../src/i18n');
const {
    stripReplyContextForModal,
    classifyModalActionInput,
    parseOptionSelectionInput,
    formatModalPrompt,
    extractModalStateInPage,
    interactWithModalInPage,
} = require('../src/modal_utils');
const TaskWatcher = require('../src/task_watcher');
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Builds an interactive JSDOM replica of Antigravity 2.36+'s `Gwd` + `q2c` + `p2c`
 * `[data-testid="interaction-takeover-card"]` multi-question questionnaire.
 */
function createQuestionnaireDOM(questions, initialOpts = {}) {
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
        pretendToBeVisual: true,
    });
    const { window } = dom;
    const { document } = window;

    window.HTMLElement.prototype.getBoundingClientRect = function () {
        if (this.style && this.style.display === 'none') {
            return { x: 0, y: 0, width: 0, height: 0, top: 0, bottom: 0, left: 0, right: 0 };
        }
        return { x: 10, y: 10, width: 420, height: 36, top: 10, bottom: 46, left: 10, right: 430 };
    };

    const state = {
        idx: 0,
        collapsed: !!initialOpts.collapsed,
        submitted: false,
        cancelled: false,
        selections: questions.map(() => []),
        writeIns: questions.map(() => ''),
        writeInActives: questions.map(() => false),
        skipped: questions.map(() => false),
    };

    const root = document.getElementById('root');

    function render() {
        root.innerHTML = '';

        // Optional unrelated battle-winner-survey that must NEVER be mistaken for an agent question
        if (initialOpts.withBattleSurvey) {
            const survey = document.createElement('div');
            survey.setAttribute('data-testid', 'battle-winner-survey');
            survey.innerHTML = `
                <div data-testid="ask-question-header-text">Why did you choose this response?</div>
                <label data-testid="ask-question-option">
                    <input type="checkbox" class="sr-only" value="1" />
                    <div data-testid="ask-question-option-text">Faster response</div>
                </label>
                <button data-testid="interaction-continue-button">Submit</button>
            `;
            root.appendChild(survey);
        }

        if (state.submitted || state.cancelled) {
            return;
        }

        const q = questions[state.idx];
        const isLast = state.idx === questions.length - 1;
        const hasAnswer = state.selections[state.idx].length > 0 || state.writeIns[state.idx].trim() !== '';

        const card = document.createElement('div');
        card.setAttribute('data-testid', 'interaction-takeover-card');
        card.className = 'agy-takeover-frame rounded-2xl bg-card-border';

        const inner = document.createElement('div');
        inner.className = 'no-focus-ring no-focus-agent-input flex flex-col';

        // Header row (mounts [data-markdown-root] with injected <style> like real Antigravity 2.36+)
        const headerRow = document.createElement('div');
        const headerText = document.createElement('div');
        headerText.setAttribute('data-testid', 'ask-question-header-text');
        const headerMd = document.createElement('div');
        headerMd.setAttribute('data-markdown-root', '');
        const headerStyle = document.createElement('style');
        headerStyle.textContent = '/* Copied from remark-github-blockquote-alert/alert.css */ .markdown-alert { direction: rtl; }';
        const headerP = document.createElement('p');
        headerP.textContent = q.question;
        headerMd.appendChild(headerStyle);
        headerMd.appendChild(headerP);
        headerText.appendChild(headerMd);
        headerRow.appendChild(headerText);

        if (q.isMultiSelect) {
            const badge = document.createElement('span');
            badge.textContent = 'Multi-select';
            headerRow.appendChild(badge);
        }

        if (questions.length > 1) {
            const prevBtn = document.createElement('button');
            prevBtn.setAttribute('aria-label', 'Previous question');
            prevBtn.disabled = state.idx === 0;
            prevBtn.addEventListener('click', () => {
                if (state.idx > 0) {
                    state.idx -= 1;
                    render();
                }
            });
            headerRow.appendChild(prevBtn);

            const prog = document.createElement('span');
            prog.setAttribute('data-testid', 'ask-question-progress');
            prog.textContent = `${state.idx + 1}/${questions.length}`;
            headerRow.appendChild(prog);

            const nextBtn = document.createElement('button');
            nextBtn.setAttribute('aria-label', 'Next question');
            nextBtn.disabled = isLast;
            nextBtn.addEventListener('click', () => {
                if (!isLast) {
                    state.idx += 1;
                    render();
                }
            });
            headerRow.appendChild(nextBtn);
        }

        const collapseBtn = document.createElement('button');
        collapseBtn.setAttribute('data-testid', 'ask-question-collapse-button');
        collapseBtn.setAttribute('aria-expanded', String(!state.collapsed));
        collapseBtn.addEventListener('click', () => {
            state.collapsed = !state.collapsed;
            render();
        });
        headerRow.appendChild(collapseBtn);

        const dismissBtn = document.createElement('button');
        dismissBtn.setAttribute('data-testid', 'ask-question-dismiss-button');
        dismissBtn.addEventListener('click', () => {
            state.cancelled = true;
            render();
        });
        headerRow.appendChild(dismissBtn);

        inner.appendChild(headerRow);

        // Collapsible body
        const body = document.createElement('div');
        if (state.collapsed) {
            body.style.display = 'none';
        }

        q.options.forEach((optText, i) => {
            const optId = String(i + 1);
            const checked = state.selections[state.idx].includes(optId);
            const label = document.createElement('label');
            label.setAttribute('data-testid', 'ask-question-option');

            const input = document.createElement('input');
            input.type = q.isMultiSelect ? 'checkbox' : 'radio';
            input.name = `ask-q-${state.idx}`;
            input.value = optId;
            input.checked = checked;
            input.className = 'peer sr-only focus:outline-none';
            input.addEventListener('change', () => {
                if (q.isMultiSelect) {
                    const cur = state.selections[state.idx];
                    state.selections[state.idx] = cur.includes(optId)
                        ? cur.filter((id) => id !== optId)
                        : [...cur, optId];
                } else {
                    state.selections[state.idx] = [optId];
                    state.writeInActives[state.idx] = false;
                }
                render();
            });
            label.appendChild(input);

            const badge = document.createElement('div');
            badge.setAttribute('data-testid', 'ask-question-shortcut-badge');
            badge.innerHTML = `<span class="font-mono">${optId}</span>`;
            label.appendChild(badge);

            const txtDiv = document.createElement('div');
            txtDiv.setAttribute('data-testid', 'ask-question-option-text');
            const optMd = document.createElement('div');
            optMd.setAttribute('data-markdown-root', '');
            const optStyle = document.createElement('style');
            optStyle.textContent = '/* Copied from remark-github-blockquote-alert/alert.css */ [data-markdown-root] :is(ul, ol) { direction: rtl; }';
            const optP = document.createElement('p');
            optP.textContent = optText;
            optMd.appendChild(optStyle);
            optMd.appendChild(optP);
            txtDiv.appendChild(optMd);
            label.appendChild(txtDiv);

            // Duplicate hover card tooltip rendered by Antigravity (must not duplicate option text)
            const hover = document.createElement('div');
            hover.setAttribute('data-testid', 'ask-question-option-hover-card');
            hover.textContent = optText;
            label.appendChild(hover);

            body.appendChild(label);
        });

        // Write-in row
        const writeLabel = document.createElement('label');
        writeLabel.htmlFor = `ask-opt-${state.idx}-__write_in__`;
        const writeRadio = document.createElement('input');
        writeRadio.id = `ask-opt-${state.idx}-__write_in__`;
        writeRadio.type = q.isMultiSelect ? 'checkbox' : 'radio';
        writeRadio.value = '__write_in__';
        writeRadio.checked = state.writeInActives[state.idx];
        writeRadio.className = 'peer sr-only';
        writeRadio.addEventListener('change', () => {
            state.writeInActives[state.idx] = !state.writeInActives[state.idx];
            if (state.writeInActives[state.idx] && !q.isMultiSelect) {
                state.selections[state.idx] = [];
            }
            render();
        });
        writeLabel.appendChild(writeRadio);

        const ta = document.createElement('textarea');
        ta.setAttribute('data-testid', 'ask-question-writein');
        ta.placeholder = 'Other (write your answer)';
        ta.value = state.writeIns[state.idx];
        ta.addEventListener('input', (ev) => {
            state.writeInActives[state.idx] = true;
            if (!q.isMultiSelect) state.selections[state.idx] = [];
            state.writeIns[state.idx] = ev.target.value;
            // Enable Continue/Submit dynamically without losing textarea focus
            const cont = card.querySelector('[data-testid="interaction-continue-button"]');
            if (cont) {
                cont.disabled = !(
                    state.selections[state.idx].length > 0 || state.writeIns[state.idx].trim() !== ''
                );
            }
        });
        writeLabel.appendChild(ta);
        body.appendChild(writeLabel);

        // Action buttons: Skip + Continue / Submit (with trailing shortcut label "Enter")
        const skipBtn = document.createElement('button');
        skipBtn.setAttribute('data-testid', 'interaction-skip-button');
        skipBtn.textContent = 'Skip';
        skipBtn.addEventListener('click', () => {
            state.skipped[state.idx] = true;
            state.selections[state.idx] = [];
            state.writeIns[state.idx] = '';
            if (!isLast) {
                state.idx += 1;
            } else {
                state.submitted = true;
            }
            render();
        });
        body.appendChild(skipBtn);

        const continueBtn = document.createElement('button');
        continueBtn.setAttribute('data-testid', 'interaction-continue-button');
        continueBtn.disabled = !hasAnswer;
        continueBtn.innerHTML = `${isLast ? 'Submit' : 'Continue'}<span>Enter</span>`;
        continueBtn.addEventListener('click', () => {
            if (continueBtn.disabled) return;
            if (!isLast) {
                state.idx += 1;
            } else {
                state.submitted = true;
            }
            render();
        });
        body.appendChild(continueBtn);

        inner.appendChild(body);
        card.appendChild(inner);
        root.appendChild(card);
    }

    render();
    return { dom, window, document, state, render };
}

const THEMEDEV_QUESTIONS = [
    {
        isMultiSelect: true,
        question: 'Bu oturumda hangi iş paketlerini yapalım?',
        options: [
            '(Recommended) kalitema.com blog altyapısı + Yazar Kutusu + Person/FAQ Schema',
            "(Recommended) emreturkmen.com düzeltmeleri (çift referans bandı + ürün kartlarını kalitema'ya bağlama + Schema)",
            '(Recommended) İlk 3 SEO blog yazısını (Avukat, Kuaför, Nakliyat) hazırlayıp ekleme',
            'Google Maps esnafı için logolu demo ekran görüntüsü alma aracı + WhatsApp şablonları',
        ],
    },
    {
        isMultiSelect: false,
        question: 'kalitema.com yazı bölümünün adı ve adresi ne olsun?',
        options: [
            '(Recommended) /rehber/ (Rehber — temada mevcut başlıkla uyumlu, esnaf diline yakın)',
            '/blog/ (Blog — klasik isimlendirme)',
        ],
    },
    {
        isMultiSelect: false,
        question: 'emreturkmen.com ana sayfasındaki "Ürünlerimi Güvenle Kullananlar" bandını nasıl düzenleyelim?',
        options: [
            '(Recommended) Alttaki tekrarı kaldır; üstte sadece gerçek 4 referans temiz tipografik rozet/link olarak kalsın',
            'Her iki ui-avatars bandını da kaldır (gerçek logolar gelene kadar gizle)',
        ],
    },
];

async function runTests() {
    console.log('🧪 Running Interactive Modal & Multi-Question ask_question tests...');
    loadLocale('tr');

    // 1. Reply-context stripping & numeric option parser
    const quoted = '[Replying to Agent\'s message: "❓ [1/3] Bu oturumda hangi iş paketlerini yapalım?"]\n\n1, 2, 3';
    assert.strictEqual(stripReplyContextForModal(quoted), '1, 2, 3');
    assert.deepStrictEqual(parseOptionSelectionInput(quoted, 4, true), [1, 2, 3]);
    assert.deepStrictEqual(parseOptionSelectionInput('1-3', 4, true), [1, 2, 3]);
    assert.deepStrictEqual(parseOptionSelectionInput('2.', 4, false), [2]);
    assert.strictEqual(parseOptionSelectionInput('1, 2', 4, false), null, 'Multi-number must return null on single-select');
    assert.strictEqual(parseOptionSelectionInput('2 paket yapalım', 4, true), null, 'Free prose must fall through to write-in');
    assert.strictEqual(classifyModalActionInput('devam et'), 'confirm');
    assert.strictEqual(classifyModalActionInput('atla'), 'skip');
    assert.strictEqual(classifyModalActionInput('iptal'), 'reject');
    console.log('  ✅ Reply quote stripping & multi-number selection parsing passed');

    // 2. End-to-end 3-question wizard via inline button actions (toggle -> continue -> single-select -> submit)
    {
        const sim = createQuestionnaireDOM(THEMEDEV_QUESTIONS, { collapsed: true, withBattleSurvey: true });
        const extracted1 = await extractModalStateInPage({ doc: sim.document, win: sim.window, autoExpand: true });

        assert(extracted1, 'Should auto-expand collapsed questionnaire and extract Question 1/3');
        assert.strictEqual(extracted1.header, 'Bu oturumda hangi iş paketlerini yapalım?');
        assert.strictEqual(extracted1.isMultiSelect, true);
        assert.deepStrictEqual(extracted1.progress, { current: 1, total: 3, text: '1/3' });
        assert.strictEqual(extracted1.options.length, 4);
        assert.strictEqual(extracted1.optionDetails[0].recommended, true);
        assert(!extracted1.options[0].includes('(Recommended)'), 'Should strip raw (Recommended) prefix cleanly');
        assert.strictEqual(extracted1.canContinue, false, 'Continue must be disabled before selecting options');
        assert.strictEqual(extracted1.isLastQuestion, false);

        // Format prompt for Telegram — verify full option text is shown in message body + qopt_ buttons
        const card1 = formatModalPrompt(extracted1, t);
        assert(card1.text.includes('[1/3] Bu oturumda hangi iş paketlerini yapalım?'));
        assert(card1.text.includes('kalitema.com blog altyapısı + Yazar Kutusu + Person/FAQ Schema'));
        assert(card1.text.includes('Google Maps esnafı için logolu demo ekran görüntüsü alma aracı + WhatsApp şablonları'));
        const kb1 = card1.buttons.reply_markup.inline_keyboard.flat();
        assert(kb1.some((b) => b.callback_data === 'qopt_1'));
        assert(kb1.some((b) => b.callback_data === 'qact_continue' && b.text.includes('Devam Et')));
        assert(kb1.some((b) => b.callback_data === 'qact_skip'));

        // Pressing Continue with 0 selections should fail gracefully with selection_required
        const prematureCont = await interactWithModalInPage(
            { action: 'continue', doc: sim.document, win: sim.window },
            extractModalStateInPage
        );
        assert.strictEqual(prematureCont.ok, false);
        assert.strictEqual(prematureCont.reason, 'selection_required');

        // Toggle options 1, 2, and 3 without double-click unchecking!
        const tog1 = await interactWithModalInPage(
            { action: 'toggle', optionIndex: 1, doc: sim.document, win: sim.window },
            extractModalStateInPage
        );
        assert.strictEqual(tog1.ok, true);
        assert.deepStrictEqual(tog1.modalState.selectedIndices, [1]);

        await interactWithModalInPage(
            { action: 'toggle', optionIndex: 2, doc: sim.document, win: sim.window },
            extractModalStateInPage
        );
        const tog3 = await interactWithModalInPage(
            { action: 'toggle', optionIndex: 3, doc: sim.document, win: sim.window },
            extractModalStateInPage
        );
        assert.deepStrictEqual(tog3.modalState.selectedIndices, [1, 2, 3]);
        assert.strictEqual(tog3.modalState.canContinue, true);

        const card1Checked = formatModalPrompt(tog3.modalState, t);
        assert(card1Checked.text.includes('✅ **1.**'));
        assert(!card1Checked.text.includes('remark-github-blockquote-alert'), 'Injected <style> CSS must never leak into modal text');
        assert(
            card1Checked.buttons.reply_markup.inline_keyboard
                .flat()
                .every((b) => !b.text.includes('remark-github-blockquote-alert')),
            'Injected <style> CSS must never leak into inline button labels'
        );
        assert(
            card1Checked.buttons.reply_markup.inline_keyboard
                .flat()
                .some((b) => b.callback_data === 'qact_continue' && b.text.includes('(3)'))
        );

        // Press Continue -> advances to Question 2/3 (Single-select, Continue button)
        const advTo2 = await interactWithModalInPage(
            { action: 'continue', doc: sim.document, win: sim.window },
            extractModalStateInPage
        );
        assert.strictEqual(advTo2.ok, true);
        assert(advTo2.modalState, 'Question 2/3 should now be active');
        assert.deepStrictEqual(advTo2.modalState.progress, { current: 2, total: 3, text: '2/3' });
        assert.strictEqual(advTo2.modalState.isMultiSelect, false);
        assert.strictEqual(advTo2.modalState.canPrev, true);

        // Select option 1 on Question 2/3 -> clicks "ContinueEnter" and advances to Question 3/3
        const advTo3 = await interactWithModalInPage(
            { action: 'select_and_continue', optionIndices: [1], doc: sim.document, win: sim.window },
            extractModalStateInPage
        );
        assert.strictEqual(advTo3.ok, true);
        assert(advTo3.modalState, 'Question 3/3 should now be active');
        assert.deepStrictEqual(advTo3.modalState.progress, { current: 3, total: 3, text: '3/3' });
        assert.strictEqual(advTo3.modalState.isLastQuestion, true);

        // Select option 1 on Question 3/3 -> clicks "SubmitEnter" and closes takeover card
        const finishRes = await interactWithModalInPage(
            { action: 'select_and_continue', optionIndices: [1], doc: sim.document, win: sim.window },
            extractModalStateInPage
        );
        assert.strictEqual(finishRes.ok, true);
        assert.strictEqual(finishRes.modalState, null, 'Questionnaire should unmount after final Submit (ignoring battle-winner-survey)');
        assert.strictEqual(sim.state.submitted, true);
        assert.deepStrictEqual(sim.state.selections, [['1', '2', '3'], ['1'], ['1']]);
    }
    console.log('  ✅ End-to-end 3-question wizard (Multi-select toggle + Continue + Single-select + Submit + battle-survey ignore) passed');

    // 3. Text reply flow (`free_input`): swipe-reply "1, 2, 3", custom write-in answer, and option text match
    {
        const sim = createQuestionnaireDOM(THEMEDEV_QUESTIONS);

        // Q1: user swipe-replies with "1, 3"
        const q1Res = await interactWithModalInPage(
            {
                action: 'free_input',
                text: '[Replying to Agent\'s message: "❓ Bu oturumda..."]\n\n1, 3',
                doc: sim.document,
                win: sim.window,
            },
            extractModalStateInPage
        );
        assert.strictEqual(q1Res.ok, true);
        assert.strictEqual(q1Res.method, 'radio');
        assert.deepStrictEqual(q1Res.modalState.progress, { current: 2, total: 3, text: '2/3' });

        // Q2: user types custom write-in text "/yazilar/ olsun"
        const q2Res = await interactWithModalInPage(
            {
                action: 'free_input',
                text: '/yazilar/ olsun',
                doc: sim.document,
                win: sim.window,
            },
            extractModalStateInPage
        );
        assert.strictEqual(q2Res.ok, true);
        assert.strictEqual(q2Res.method, 'write-in');
        assert.deepStrictEqual(q2Res.modalState.progress, { current: 3, total: 3, text: '3/3' });

        // Q3: user types "2"
        const q3Res = await interactWithModalInPage(
            {
                action: 'free_input',
                text: '2',
                doc: sim.document,
                win: sim.window,
            },
            extractModalStateInPage
        );
        assert.strictEqual(q3Res.ok, true);
        assert.strictEqual(q3Res.modalState, null);
        assert.strictEqual(sim.state.submitted, true);
        assert.deepStrictEqual(sim.state.selections[0], ['1', '3']);
        assert.strictEqual(sim.state.writeIns[1], '/yazilar/ olsun');
        assert.deepStrictEqual(sim.state.selections[2], ['2']);
    }
    console.log('  ✅ Text reply flow ("1, 3" multi-number + write-in custom answer + "Continue"/"Submit") passed');

    // 4. Localhost dev-server login dialog inside built-in browser must be ignored
    {
        const loginDom = new JSDOM(
            `<!doctype html><html><body>
                <div role="dialog">
                    <label>E-posta veya Telefon Numarası<input type="text" /></label>
                    <label>Şifre<input type="password" /></label>
                    <button>Giriş Yap</button>
                </div>
            </body></html>`,
            { url: 'http://localhost:3000/login', pretendToBeVisual: true }
        );
        loginDom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 300, height: 40 });
        const loginModal = await extractModalStateInPage({ doc: loginDom.window.document, win: loginDom.window });
        assert.strictEqual(loginModal, null, 'Non-Antigravity web page login dialog must never be detected as an agent modal');
    }
    console.log('  ✅ Non-Antigravity web page login dialog exclusion passed');

    // 5. TaskWatcher detects tool-only `ask_question` PLANNER_RESPONSE (empty content)
    {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agts-tw-askq-'));
        const convId = '59218a65-39f4-4b38-81e8-968e0b888d99';
        const logsDir = path.join(tmpRoot, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
        fs.mkdirSync(logsDir, { recursive: true });
        const transcriptPath = path.join(logsDir, 'transcript_full.jsonl');
        fs.writeFileSync(transcriptPath, '{"step_index":1,"source":"MODEL","type":"GENERIC","status":"DONE"}\n');

        let receivedNotification = null;
        const origHome = os.homedir;
        os.homedir = () => tmpRoot;
        try {
            const tw = new TaskWatcher({
                appDataName: 'antigravity',
                onNotification: (payload) => {
                    receivedNotification = payload;
                },
            });
            tw.setActiveConversation(convId);
            fs.appendFileSync(
                transcriptPath,
                JSON.stringify({
                    step_index: 2,
                    source: 'MODEL',
                    type: 'PLANNER_RESPONSE',
                    status: 'DONE',
                    content: '',
                    tool_calls: [{ name: 'ask_question', args: { questions: '[]' } }],
                }) + '\n'
            );
            tw._processNewContent(convId, transcriptPath);
            tw.stop();
        } finally {
            os.homedir = origHome;
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }

        assert(receivedNotification, 'TaskWatcher should emit notification for tool-only ask_question');
        assert.strictEqual(receivedNotification.type, 'agent_proactive_question');
        assert.strictEqual(receivedNotification.conversationId, convId);
    }
    console.log('  ✅ TaskWatcher proactive ask_question detection passed');

    loadLocale('en');
    console.log('✅ All Interactive Modal & ask_question tests passed!');
}

runTests().catch((err) => {
    console.error('❌ Modal tests failed:', err);
    process.exit(1);
});

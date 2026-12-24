const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadLocale, t } = require('../src/i18n');
const { createTopics, readTurns, questionToModal } = require('../src/topics');

loadLocale('en');
const CHAT = 100;
const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';

/** A small Antigravity: chats with transcripts, one window, questions. */
function fakeApp(brainDir) {
    const chats = {};
    let clock = Date.parse('2026-12-24T10:00:00Z');
    const app = {
        chats, open: true, screen: { path: '/', search: '?project=p1' }, visits: [], sentTo: [], lastResolved: 'main-thread', swallow: false,
        add(id, name, pinned) {
            chats[id] = {
                annotations: { title: name, pinned }, summary: name, status: 1, notFullyIdle: false, stepCount: 0,
                lastUserInputStepIndex: 0, lastModifiedTime: { seconds: 1 }, waitingSteps: [],
                workspaces: [{ workspaceFolderAbsoluteUri: 'file:///x/n8n' }],
            };
            app.say(id, 'old question', 'old answer');
        },
        row(id, row) {
            const c = chats[id];
            const dir = path.join(brainDir, id, '.system_generated', 'logs');
            fs.mkdirSync(dir, { recursive: true });
            clock += 1000;
            const at = new Date(clock).toISOString().replace(/\.\d+Z/, 'Z');
            fs.appendFileSync(path.join(dir, 'transcript_full.jsonl'), JSON.stringify({ step_index: c.stepCount++, status: 'DONE', created_at: at, ...row }) + '\n');
            c.lastModifiedTime.seconds++;
        },
        user(id, text) {
            chats[id].lastUserInputStepIndex = chats[id].stepCount;
            app.row(id, { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
        },
        model(id, content, tool) { app.row(id, { source: 'MODEL', type: 'PLANNER_RESPONSE', content, tool_calls: tool ? [{ name: tool }] : undefined }); },
        busy(id, on) { chats[id].status = on ? 2 : 1; chats[id].notFullyIdle = on; },
        say(id, q, a) { app.user(id, q); app.model(id, a); },
        finish(id, a) { app.model(id, a); app.busy(id, false); },
        ask(id, questions) {
            app.model(id, 'I need to know one thing.', 'ask_question');
            const c = chats[id];
            c.questions = questions.map(q => ({ ...q, checked: [] }));
            c.waitingSteps = [{ stepIndex: c.stepCount, step: { requestedInteraction: { interaction: { case: 'askQuestion', value: { questions: questions.map(q => ({ question: q.header, options: q.options.map(text => ({ text })), isMultiSelect: !!q.multi })) } } } } }];
        },
    };
    const onScreen = () => (app.screen.path.match(/\/c\/(.+)/) || [])[1] || null;
    const modal = () => {
        const q = chats[onScreen()]?.questions?.[0];
        return q ? { header: q.header, options: q.options, optionDetails: q.options.map((text, i) => ({ index: i + 1, text, checked: q.checked.includes(i + 1) })), isMultiSelect: !!q.multi } : null;
    };
    app.cdp = {
        readAppState: async (port, body) => (app.open
            ? JSON.parse(JSON.stringify(new Function('state', body)({ trajectorySummaries: { summaries: chats } }))) : null),
        getScreen: async () => ({ ...app.screen, threadId: onScreen() }),
        goToScreen: async (port, s) => { app.screen = { path: s.path, search: s.search }; },
        switchAgentThread: async (port, name, ws, id) => { app.screen = { path: `/c/${id}`, search: '' }; app.visits.push(id); app.lastResolved = id; },
        getLastResolvedThreadId: () => app.lastResolved,
        setLastResolvedThreadId: (id) => { app.lastResolved = id; },
        getInteractiveModalState: async () => modal(),
        verifyChatMessageSent: async () => false,
        sendViaCDP: async (text) => {
            const id = onScreen();
            assert(id, 'nothing may be sent on the "new chat" screen');
            app.sentTo.push([id, text]);
            if (!app.swallow) { app.user(id, text); app.busy(id, true); }
            return 'target';
        },
        stopAgent: async () => { const id = onScreen(); const was = chats[id].status !== 1; app.busy(id, false); return was; },
        captureFullIDEScreenshot: async () => Buffer.from(`png:${onScreen()}`),
        interactWithModal: async (port, spec) => {
            const c = chats[onScreen()];
            const q = c.questions?.[0];
            if (!q) return { ok: false, reason: 'no_modal' };
            if (spec.action === 'toggle') { q.checked.push(spec.optionIndex); return { ok: true, modalState: modal() }; }
            if (spec.action === 'continue' && !q.checked.length) return { ok: false, reason: 'selection_required' };
            c.answered = [...(c.answered || []), spec];
            c.questions.shift();
            if (!c.questions.length) c.waitingSteps = [];
            return { ok: true, modalState: modal() };
        },
    };
    return app;
}

/** Telegram with topics; remembers everything the bot did. */
function fakeTelegram() {
    let id = 1000;
    let topic = 10;
    const tg = { sent: [], calls: [], topics: new Map(), fail: null };
    const send = (kind) => async (chat, what, opts = {}) => {
        if (tg.fail) { const e = tg.fail; tg.fail = null; throw e; }
        if (opts.message_thread_id && !tg.topics.has(opts.message_thread_id)) {
            throw Object.assign(new Error('400: Bad Request: message thread not found'), { response: { error_code: 400 } });
        }
        const m = { message_id: ++id, kind, chat, text: what, opts, topic: opts.message_thread_id || null };
        tg.sent.push(m);
        return m;
    };
    Object.assign(tg, {
        sendMessage: send('text'), sendPhoto: send('photo'), sendDocument: send('document'),
        editMessageText: async (chat, mid, _, text, opts) => { tg.calls.push(['editText', mid, text, opts]); },
        editMessageReplyMarkup: async (chat, mid, _, markup) => { tg.calls.push(['editButtons', mid, markup.inline_keyboard.flat().map(b => b.text).join('|')]); },
        callApi: async (method, p) => {
            tg.calls.push([method, p]);
            if (method === 'createForumTopic') { tg.topics.set(++topic, p.name); return { message_thread_id: topic, name: p.name }; }
            if (method === 'editForumTopic') tg.topics.set(p.message_thread_id, p.name);
            if (method === 'deleteForumTopic') tg.topics.delete(p.message_thread_id);
            return true;
        },
    });
    tg.topicNamed = (name) => [...tg.topics].find(([, n]) => n === name)?.[0];
    tg.take = () => tg.sent.splice(0).map(m => ({ ...m }));
    return tg;
}

function setup(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agts-topics-')), old = {}) {
    const app = old.app || fakeApp(path.join(dir, 'brain'));
    const tg = old.tg || fakeTelegram();
    const time = { now: Date.now() };
    const waits = [];
    const topics = createTopics({
        telegram: tg, chatId: String(CHAT), cdp: app.cdp, port: () => 1, t,
        stateFile: path.join(dir, 'topics.json'), brainDir: path.join(dir, 'brain'),
        now: () => time.now,
        sleep: async (ms) => { waits.push(ms); },
        toHtml: (s) => s,
        sendLong: async (ctx, text, prefix, buttons, replyTo) => {
            try { return [(await ctx.reply(text, { ...(buttons || {}), ...(replyTo ? { replyTo } : {}) })).message_id]; } catch (_) { return []; }
        },
        isAgentApp: () => app.isAgent !== false,
        isBotCommand: (c) => ['new', 'agents', 'workspace'].includes(c),
        isPassthroughCommand: (c) => ['quota', 'status', 'artifacts', 'model', 'mode', 'rename', 'unpin'].includes(c),
        hasPendingFlow: old.hasPendingFlow,
        keyboard: old.keyboard,
        quote: (ctx) => (ctx.message.quoted ? `[${ctx.message.quoted}] ` : ''),
    });
    let mid = 1;
    const settle = () => new Promise(r => setTimeout(r, 15));
    const write = async (topicId, text, extra = {}) => {
        const passed = [];
        const message = { message_id: mid++, text, message_thread_id: topicId, ...extra };
        const ctx = { chat: { id: CHAT }, message, reply: (x, o) => tg.sendMessage(CHAT, x, { ...o, message_thread_id: topicId }) };
        await topics.middleware(ctx, async () => { passed.push(1); });
        await settle();
        return { passed: passed.length > 0, id: message.message_id, ctx };
    };
    const press = async (m, data) => {
        const alerts = [];
        const ctx = {
            chat: { id: CHAT },
            callbackQuery: { data, message: { message_id: m.message_id, message_thread_id: m.topic, reply_markup: m.opts.reply_markup } },
            answerCbQuery: async (text, o) => { if (text) alerts.push(text); },
        };
        await topics.middleware(ctx, async () => { alerts.push('PASSED'); });
        await settle();
        return alerts;
    };
    return { dir, app, tg, time, waits, topics, write, press };
}

async function started() {
    const s = setup();
    s.app.add(A, 'Alpha', true);
    s.app.add(B, 'Beta', true);
    s.app.add(C, 'Not pinned', false);
    await s.topics.start();
    await s.topics.tick();
    s.a = s.tg.topicNamed('Alpha');
    s.b = s.tg.topicNamed('Beta');
    return s;
}

const tests = {
    async 'only pinned chats get a topic, and nothing old is sent'() {
        const s = setup();
        s.app.add(A, 'Alpha', true);
        s.app.add(C, 'Not pinned', false);
        assert.strictEqual(s.topics.isEnabled(), false, 'off by default');
        await s.topics.start();
        const settings = s.tg.calls.find(c => c[0] === 'setMySettings')[1];
        assert.strictEqual(settings.has_topics_enabled, true);
        assert(!('chat_id' in settings));
        await s.topics.tick();
        await s.topics.tick();
        assert.deepStrictEqual([...s.tg.topics.values()], ['Alpha']);
        const sent = s.tg.take();
        assert.strictEqual(sent.length, 1, 'only the greeting');
        assert(sent[0].text.includes('n8n') && sent[0].opts.disable_notification);
        // Pinning and renaming on the computer count too
        s.app.chats[C].annotations = { title: 'Now pinned', pinned: true };
        s.app.chats[A].annotations.title = 'Alpha 2';
        await s.topics.tick();
        assert.deepStrictEqual([...s.tg.topics.values()], ['Alpha 2', 'Now pinned']);
        s.topics.stop();
    },

    async 'two chats work side by side and each answer lands in its own topic'() {
        const s = await started();
        s.tg.take();
        const first = await s.write(s.a, 'long job');
        const second = await s.write(s.b, 'short job');
        assert.deepStrictEqual(s.app.sentTo, [[A, 'long job'], [B, 'short job']]);
        assert.deepStrictEqual(s.app.screen, { path: '/', search: '?project=p1' }, 'the window shows what it showed before');
        assert.strictEqual(s.app.lastResolved, 'main-thread', 'the active chat of the main chat stays');

        s.app.model(A, 'Started, waiting for it.'); // text without a tool, but the chat still runs
        s.app.finish(B, 'short done');
        assert.strictEqual(await s.topics.tick(), true);
        let sent = s.tg.take();
        assert.deepStrictEqual(sent.map(m => [m.topic, m.text, m.opts.replyTo]), [[s.b, 'short done', second.id]]);
        assert(!sent[0].opts.disable_notification);

        s.app.finish(A, 'long done');
        await s.topics.tick();
        sent = s.tg.take();
        assert.deepStrictEqual(sent.map(m => [m.topic, m.text, m.opts.replyTo]), [[s.a, 'long done', first.id]]);
        assert.strictEqual(await s.topics.tick(), false);
        assert.strictEqual(s.tg.take().length, 0, 'an answer is sent once');
        assert.deepStrictEqual(s.app.visits, [A, B], 'answers are read without touching the window');
        s.topics.stop();
    },

    async 'the transcript may be late, and two quick messages both get their answer'() {
        const s = await started();
        s.tg.take();
        const one = await s.write(s.a, 'first');
        const two = await s.write(s.a, 'second');
        // first turn, then second turn, without a pause in between
        fs.writeFileSync(path.join(s.dir, 'brain', A, '.system_generated', 'logs', 'transcript_full.jsonl'), '');
        s.app.user(A, 'first'); s.app.model(A, 'answer 1'); s.app.user(A, 'second');
        s.app.busy(A, false);
        s.app.chats[A].stepCount++; // the app is one step ahead of the file
        await s.topics.tick();
        assert.strictEqual(s.tg.take().length, 0, 'waits for the file');
        s.app.chats[A].stepCount--;
        s.app.model(A, 'answer 2');
        await s.topics.tick();
        assert.deepStrictEqual(s.tg.take().map(m => [m.text, m.opts.replyTo]), [['answer 1', one.id], ['answer 2', two.id]]);
        s.topics.stop();
    },

    async 'a question comes to the topic without the window and is answered from there'() {
        const s = await started();
        s.tg.take();
        await s.write(s.a, 'pick a color');
        s.app.ask(A, [{ header: 'Color?', options: ['(Recommended) Blue', 'Green'] }]);
        const visits = s.app.visits.length;
        await s.topics.tick();
        await s.topics.tick();
        const [card, ...more] = s.tg.take();
        assert.strictEqual(more.length, 0, 'one question, one message');
        assert.strictEqual(card.topic, s.a);
        assert(card.text.includes('I need to know one thing.') && card.text.includes('Color?') && card.text.includes('Blue'));
        assert.deepStrictEqual(card.opts.reply_markup.inline_keyboard.flat().map(b => b.callback_data), ['ans_1', 'ans_2', 'qact_skip']);
        assert.strictEqual(s.app.visits.length, visits, 'showing a question does not need the window');

        assert.deepStrictEqual(await s.press(card, 'ans_2'), []);
        assert.deepStrictEqual(s.app.chats[A].answered, [{ action: 'select_and_continue', optionIndices: [2] }]);
        assert.strictEqual(s.app.screen.path, '/');
        assert(s.tg.calls.some(c => c[0] === 'editButtons' && c[1] === card.message_id && c[2].includes('Green')));
        s.app.finish(A, 'Green it is');
        await s.topics.tick();
        assert.deepStrictEqual(s.tg.take().map(m => [m.topic, m.text]), [[s.a, 'Green it is']]);
        // Pressing the old card again does nothing
        assert.deepStrictEqual(await s.press(card, 'ans_1'), [t('topics.card_closed')]);
        assert.strictEqual(s.app.chats[A].answered.length, 1);
        s.topics.stop();
    },

    async 'multi-select, several questions, and a question that changed on the computer'() {
        const s = await started();
        s.tg.take();
        await s.write(s.b, 'ask me');
        s.app.ask(B, [{ header: 'Which ones?', options: ['x', 'y'], multi: true }, { header: 'Sure?', options: ['yes', 'no'] }]);
        await s.topics.tick();
        const [card] = s.tg.take();
        assert(card.text.includes('[1/2]'));
        assert.deepStrictEqual(await s.press(card, 'qact_continue'), [t('interactive_modal.select_at_least_one')]);
        await s.press(card, 'qopt_2');
        const edit = s.tg.calls.filter(c => c[0] === 'editText').pop();
        assert(edit[1] === card.message_id && edit[2].includes('✅ **2.** y'));
        await s.press(card, 'qact_continue');
        assert(s.tg.calls.filter(c => c[0] === 'editText').pop()[2].includes('Sure?'), 'next question in the same message');

        s.app.chats[B].questions[0].header = 'Delete everything?';
        assert.deepStrictEqual(await s.press(card, 'ans_1'), [t('topics.card_changed')]);
        assert.strictEqual(s.app.chats[B].answered.length, 1, 'a question nobody saw is never answered');
        await s.press(card, 'ans_2'); // now it was shown
        assert.deepStrictEqual(s.app.chats[B].answered[1], { action: 'select_and_continue', optionIndices: [2] });

        // Answered on the computer: the buttons disappear
        s.app.ask(B, [{ header: 'Again?', options: ['yes'] }]);
        await s.topics.tick();
        const again = s.tg.take().pop();
        s.app.chats[B].waitingSteps = []; s.app.chats[B].questions = [];
        await s.topics.tick();
        assert(s.tg.calls.some(c => c[0] === 'editButtons' && c[1] === again.message_id && c[2] === t('topics.card_closed')));
        s.topics.stop();
    },

    async 'work done on the computer arrives silently'() {
        const s = await started();
        s.tg.take();
        s.app.say(A, 'typed at the desk 1', 'desk answer 1');
        s.app.say(A, 'typed at the desk 2', 'desk answer 2');
        await s.topics.tick();
        const sent = s.tg.take();
        assert.strictEqual(sent.length, 1);
        assert(sent[0].text.startsWith('> 💻 typed at the desk 2') && sent[0].text.endsWith('desk answer 2'));
        assert.strictEqual(sent[0].opts.disable_notification, true);
        // The agent speaks on its own (timer): that one may ring
        s.app.model(A, 'timer is over');
        await s.topics.tick();
        const [timer] = s.tg.take();
        assert(timer.text === 'timer is over' && !timer.opts.disable_notification);
        s.topics.stop();
    },

    async 'unpinning asks first, the chat itself is never touched'() {
        const s = await started();
        s.tg.take();
        s.app.chats[A].annotations.pinned = false;
        s.app.chats[B].annotations.pinned = false;
        await s.topics.tick();
        assert.strictEqual(s.tg.take().length, 0, 'one look is not enough');
        await s.topics.tick();
        await s.topics.tick();
        const asks = s.tg.take();
        assert.deepStrictEqual(asks.map(m => [m.topic, m.text]), [[s.a, t('topics.unpinned_ask')], [s.b, t('topics.unpinned_ask')]]);
        await s.press(asks[0], 'tp_del');
        await s.press(asks[1], 'tp_keep');
        assert.deepStrictEqual([...s.tg.topics.values()], ['Beta']);
        assert(s.app.chats[A], 'chat stays');
        await s.topics.tick();
        assert.strictEqual(s.tg.take().length, 0);
        await s.write(s.b, 'still works');
        assert.deepStrictEqual(s.app.sentTo.pop(), [B, 'still works']);
        // Pinned again: a new topic
        s.app.chats[A].annotations.pinned = true;
        await s.topics.tick();
        assert.deepStrictEqual([...s.tg.topics.values()], ['Beta', 'Alpha']);
        s.topics.stop();
    },

    async 'app closed or still loading: no topic is given up'() {
        const s = await started();
        s.tg.take();
        s.app.open = false;
        for (let i = 0; i < 30; i++) assert.strictEqual(await s.topics.tick(), false);
        s.app.open = true;
        const chat = s.app.chats[A];
        delete s.app.chats[A];
        for (let i = 0; i < 10; i++) await s.topics.tick();
        assert.strictEqual(s.tg.take().length, 0);
        await s.write(s.a, 'hello');
        assert(s.tg.take().pop().text.includes(t('topics.chat_missing')));
        assert.strictEqual(s.app.sentTo.length, 0, 'never sent to another chat');
        s.app.isAgent = false; // switched to the IDE
        for (let i = 0; i < 30; i++) assert.strictEqual(await s.topics.tick(), false);
        await s.write(s.b, 'hello');
        assert(s.tg.take().pop().text.includes(t('topics.needs_agent_app')));
        s.app.isAgent = true;
        s.app.chats[A] = chat;
        await s.topics.tick();
        assert.strictEqual(s.tg.topics.size, 2);
        s.topics.stop();
    },

    async 'topic deleted by hand, flood wait, failed sends'() {
        const s = await started();
        s.tg.take();
        await s.write(s.a, 'job');
        s.tg.topics.delete(s.a);
        s.app.finish(A, 'done');
        await s.topics.tick();
        const fresh = s.tg.topicNamed('Alpha');
        assert(fresh && fresh !== s.a);
        assert.deepStrictEqual(s.tg.take().map(m => [m.topic, m.text]), [[fresh, 'done']]);

        await s.write(fresh, 'job 2');
        s.app.finish(A, 'done 2');
        s.tg.fail = Object.assign(new Error('429: Too Many Requests'), { response: { error_code: 429, parameters: { retry_after: 3 } } });
        await s.topics.tick();
        assert(s.waits.includes(4000));
        assert.deepStrictEqual(s.tg.take().map(m => m.text), ['done 2']);

        await s.write(fresh, 'job 3');
        s.app.finish(A, 'done 3');
        s.tg.fail = new Error('network');
        assert.strictEqual(await s.topics.tick(), true, 'tries again');
        await s.topics.tick();
        assert.deepStrictEqual(s.tg.take().map(m => m.text), ['done 3']);
        s.topics.stop();
    },

    async 'commands, other messages, and a message that did not arrive'() {
        const s = await started();
        s.tg.take();
        assert.strictEqual((await s.write(undefined, 'main chat')).passed, true, 'the main chat is not touched');
        assert.strictEqual((await s.write(999, 'unknown topic')).passed, true);
        assert.strictEqual((await s.write(s.a, undefined, { photo: [] })).passed, true, 'photos go on to the media handler');
        await s.write(s.a, '/new');
        assert(s.tg.take().pop().text.includes('/new'));
        assert.strictEqual(s.app.sentTo.length, 0);

        await s.write(s.a, '/latest');
        assert.strictEqual(s.tg.take().pop().text, 'old answer');
        await s.write(s.a, 'go', { quoted: 'q' });
        assert.deepStrictEqual(s.app.sentTo.pop(), [A, '[q] go']);
        await s.write(s.a, '/stop');
        assert.strictEqual(s.tg.take().pop().text, t('stop.stopped'));
        assert.strictEqual(s.app.chats[A].status, 1);

        const { ctx } = await s.write(s.b, undefined, { voice: {} });
        assert.strictEqual(await s.topics.sendFrom(ctx, 'voice text'), true);
        assert.deepStrictEqual(s.app.sentTo.pop(), [B, 'voice text']);
        assert.strictEqual(await s.topics.sendFrom({ chat: { id: CHAT }, message: {} }, 'x'), false);

        s.app.busy(B, false);
        s.app.swallow = true;
        await s.write(s.b, 'lost');
        assert.strictEqual(s.tg.take().pop().text, t('topics.not_confirmed'));
        s.topics.stop();
        await s.write(s.a, 'while off');
        assert.strictEqual(s.tg.take().pop().text, t('topics.off_note'));
        assert.notStrictEqual(s.app.sentTo.pop()[1], 'while off');
    },

    async 'errors and turns without text are reported'() {
        const s = await started();
        s.tg.take();
        await s.write(s.a, 'x');
        s.app.row(A, { source: 'SYSTEM', type: 'ERROR_MESSAGE', content: 'No capacity' });
        s.app.busy(A, false);
        await s.topics.tick();
        assert.strictEqual(s.tg.take().pop().text, t('topics.agent_error', { error: 'No capacity' }));
        await s.write(s.a, 'y');
        s.app.busy(A, false);
        assert.strictEqual(await s.topics.tick(), true);
        s.time.now += 61000;
        await s.topics.tick();
        assert.strictEqual(s.tg.take().pop().text, t('ask.done_empty'));
        s.topics.stop();
    },

    async 'a restart keeps the topics and sends what finished meanwhile'() {
        const s = await started();
        await s.write(s.a, 'job');
        s.topics.stop();
        s.tg.take();
        s.app.finish(A, 'finished while the bot was off');
        const again = setup(s.dir, s);
        await again.topics.start();
        await again.topics.tick();
        assert.strictEqual(s.tg.topics.size, 2, 'no second set of topics');
        assert.deepStrictEqual(s.tg.take().map(m => [m.topic, m.text]), [[s.a, 'finished while the bot was off']]);
        again.topics.stop();
    },

    async 'readTurns and questionToModal'() {
        const rows = [
            { step_index: 0, type: 'USER_INPUT', created_at: '1', content: 'plain' },
            { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '2', content: '<thought>hm</thought>\nreal' },
            { step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', created_at: '3', content: 'working', tool_calls: [{}] },
        ];
        const r = readTurns(rows);
        assert.deepStrictEqual(r.turns, [{ user: 'plain', answer: { text: 'real', at: '2' }, error: null }]);
        assert.strictEqual(r.lastText, 'working');
        assert.strictEqual(r.lastStep, 2);
        assert.strictEqual(readTurns(rows, '2').turns[0].answer, null);
        const m = questionToModal([{ question: 'Q', options: ['A (Recommended)', 'B'], multi: false }]);
        assert.deepStrictEqual(m.optionDetails.map(x => [x.text, x.recommended]), [['A', true], ['B', false]]);
    },

    async 'topic reply keyboard, screenshot, bottom buttons, and command passthrough'() {
        const kbMarkup = { reply_markup: { keyboard: [['🧠 Gemini', '🚀 Turbo'], ['📸 Screen', '📦 Artifacts', '💬 Latest', '⏹ Stop']], resize_keyboard: true, is_persistent: true } };
        let pendingRename = false;
        const s = setup(undefined, {
            keyboard: async () => kbMarkup,
            hasPendingFlow: () => pendingRename,
        });
        s.app.add(A, 'Alpha', true);
        s.app.add(B, 'Beta', true);
        await s.topics.start();
        await s.topics.tick();
        const a = s.tg.topicNamed('Alpha');
        const b = s.tg.topicNamed('Beta');

        // 1. Intro message includes the persistent reply keyboard
        const intros = s.tg.take();
        assert.strictEqual(intros.length, 2);
        assert.deepStrictEqual(intros[0].opts.reply_markup, kbMarkup.reply_markup);

        // 2. /screenshot and 📸 button capture that topic's chat and restore the window
        await s.write(a, '/screenshot');
        let [photo] = s.tg.take();
        assert.strictEqual(photo.kind, 'photo');
        assert.strictEqual(photo.topic, a);
        assert.strictEqual(photo.text.source.toString(), `png:${A}`);
        assert.deepStrictEqual(photo.opts.reply_markup, kbMarkup.reply_markup);
        assert.deepStrictEqual(s.app.screen, { path: '/', search: '?project=p1' });
        assert.strictEqual(s.app.lastResolved, 'main-thread');

        await s.write(b, '📸 Screen');
        [photo] = s.tg.take();
        assert.strictEqual(photo.topic, b);
        assert.strictEqual(photo.text.source.toString(), `png:${B}`);

        // 3. 💬 Latest and ⏹ Stop bottom buttons operate on that topic's chat
        await s.write(a, '💬 Latest');
        const [lat] = s.tg.take();
        assert.strictEqual(lat.text, 'old answer');
        assert.deepStrictEqual(lat.opts.reply_markup, kbMarkup.reply_markup);

        await s.write(a, 'work');
        assert.strictEqual(s.app.chats[A].status, 2);
        await s.write(a, '⏹ Stop');
        const [stopped] = s.tg.take();
        assert.strictEqual(stopped.text, t('stop.stopped'));
        assert.strictEqual(s.app.chats[A].status, 1);

        // 4. Bot commands (/quota, /artifacts, /model) & menu emojis pass through to main handlers,
        //    while main-chat switchers (/workspace) stay guarded and agent slash commands (/compact) go to the chat
        assert.strictEqual((await s.write(a, '/quota')).passed, true);
        assert.strictEqual((await s.write(a, '/artifacts')).passed, true);
        assert.strictEqual((await s.write(a, '📦 Artifacts')).passed, true);
        assert.strictEqual((await s.write(a, '🧠 Gemini')).passed, true);
        assert.strictEqual((await s.write(a, '🚀 Turbo')).passed, true);

        assert.strictEqual((await s.write(a, '/workspace foo')).passed, false);
        assert(s.tg.take().pop().text.includes('/workspace'));

        await s.write(b, '/compact');
        assert.deepStrictEqual(s.app.sentTo.pop(), [B, '/compact']);

        // 5. Pending interactive flow (e.g. /rename reply) passes through instead of going to the agent
        pendingRename = true;
        assert.strictEqual((await s.write(a, 'New Topic Title')).passed, true);
        pendingRename = false;

        // 6. chatOf, nameOf, and withChat helpers
        assert.strictEqual(s.topics.chatOf({ chat: { id: CHAT }, message: { message_thread_id: a } }), A);
        assert.strictEqual(s.topics.chatOf({ chat: { id: CHAT }, callbackQuery: { message: { message_thread_id: b } } }), B);
        assert.strictEqual(s.topics.nameOf(A), 'Alpha');
        const insideId = await s.topics.withChat(B, async () => s.app.screen.path);
        assert.strictEqual(insideId, `/c/${B}`);
        assert.strictEqual(s.app.screen.path, '/');

        s.topics.stop();
    },
};

(async () => {
    const warn = console.warn, error = console.error;
    for (const [name, fn] of Object.entries(tests)) {
        console.warn = console.error = () => {};
        try { await fn(); } catch (e) { console.warn = warn; console.error = error; console.error(`✗ ${name}\n`, e); process.exit(1); }
        console.warn = warn; console.error = error;
        console.log(`✓ ${name}`);
    }
    console.log('✅ Topics tests passed!');
    process.exit(0);
})();

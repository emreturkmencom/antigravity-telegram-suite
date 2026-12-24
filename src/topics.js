/**
 * Topics: every chat that is pinned in Antigravity gets its own topic in the private chat with the bot.
 *
 * - What is written in a topic goes to that chat only; answers and questions come back to the same topic.
 * - Chats run side by side. Their state is read from the app's own store (running, waiting, finished)
 *   and the answers from their transcripts, so nothing has to be on screen for that.
 * - Only sending a message, pressing an answer button and /stop need the window. They bring the chat to
 *   the front for a few seconds and then put back what was there (see ui_lock.js).
 * - Everything outside a topic works as if this file did not exist.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const uiLock = require('./ui_lock');
const { formatModalPrompt, stripReplyContextForModal } = require('./modal_utils');

const DEFAULT_STATE_FILE = path.join(os.homedir(), '.gemini', 'antigravity', 'agts_topics.json');
const DEFAULT_BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
const TAIL_BYTES = 8 * 1024 * 1024;
const POLL_BUSY_MS = 3000;
const POLL_IDLE_MS = 15000;
// The transcript is written a few seconds after the app says "finished"
const ANSWER_WAIT_MS = 10000;
const FLUSH_WAIT_MS = 60000;
const UNPINNED_TICKS = 2;
const MISSING_TICKS = 20;
const TOPIC_GONE_RE = /thread not found|topic_id_invalid|topic.*(deleted|not found)/i;
const REJECT_WORDS = new Set(['reddet', 'reject', 'hayır', 'no', 'skip', 'atla', 'iptal', 'cancel']);

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const lettersOnly = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const fingerprint = (s) => { const x = lettersOnly(s); return x.length > 120 ? `${x.slice(0, 60)}~${x.slice(-60)}` : x; };
const oneLine = (s, max) => {
    const chars = Array.from(String(s || '').replace(/\s+/g, ' ').trim());
    return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('');
};

/** Body of a function that runs inside the app (see readAppState): pinned chats plus the ones in `ids`. */
function snapshotScript(ids) {
    return `
        const ids = new Set(${JSON.stringify(ids)});
        const all = state.trajectorySummaries.summaries || {};
        const chats = {};
        for (const [id, v] of Object.entries(all)) {
            const pinned = !!(v.annotations && v.annotations.pinned);
            if (!pinned && !ids.has(id)) continue;
            const uri = String((v.workspaces && v.workspaces[0] && v.workspaces[0].workspaceFolderAbsoluteUri) || '');
            let workspace = uri.split('/').filter(Boolean).pop() || '';
            try { workspace = decodeURIComponent(workspace); } catch (_) {}
            const waiting = (v.waitingSteps || [])[0];
            const ask = waiting && waiting.step && waiting.step.requestedInteraction && waiting.step.requestedInteraction.interaction;
            chats[id] = {
                pinned,
                name: String((v.annotations && v.annotations.title) || v.summary || ''),
                workspace,
                running: v.status !== 1 || !!v.notFullyIdle,
                steps: Number(v.stepCount || 0),
                userStep: Number(v.lastUserInputStepIndex || 0),
                modified: Number((v.lastModifiedTime && v.lastModifiedTime.seconds) || 0),
                card: waiting ? {
                    step: Number(waiting.stepIndex || 0),
                    questions: ask && ask.case === 'askQuestion'
                        ? (ask.value.questions || []).map(q => ({
                            question: String(q.question || ''),
                            options: (q.options || []).map(o => String(o.text || '')),
                            multi: !!q.isMultiSelect,
                        }))
                        : null,
                } : null,
            };
        }
        return { total: Object.keys(all).length, chats };
    `;
}

/** The first question of a waiting chat, in the shape formatModalPrompt expects. */
function questionToModal(questions) {
    const q = questions[0];
    const optionDetails = q.options.map((raw, i) => ({
        index: i + 1,
        id: String(i + 1),
        text: raw.replace(/\s*\(Recommended\)\s*/gi, ' ').trim(),
        recommended: /\(recommended\)/i.test(raw),
        checked: false,
        disabled: false,
    }));
    return {
        header: q.question,
        options: optionDetails.map(o => o.text),
        optionDetails,
        selectedIndices: [],
        isMultiSelect: q.multi,
        progress: questions.length > 1 ? { current: 1, total: questions.length } : null,
        isLastQuestion: questions.length === 1,
        canPrev: false,
        canSkip: true,
    };
}

function readRows(file) {
    let fd;
    try {
        const { size } = fs.statSync(file);
        const length = Math.min(size, TAIL_BYTES);
        const buffer = Buffer.alloc(length);
        fd = fs.openSync(file, 'r');
        fs.readSync(fd, buffer, 0, length, size - length);
        const lines = buffer.toString('utf8').split('\n');
        if (length < size) lines.shift(); // cut in the middle
        const rows = [];
        for (const line of lines) {
            if (!line.trim()) continue;
            try { rows.push(JSON.parse(line)); } catch (_) { /* half-written last line */ }
        }
        return rows;
    } catch (_) {
        return [];
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

const isModelText = (r) => r.source === 'MODEL' && r.type === 'PLANNER_RESPONSE' && r.status === 'DONE';
const cleanModelText = (s) => String(s || '').replace(/<thought>[\s\S]*?<\/thought>\n?/g, '').trim();

/**
 * What happened in a chat after `since` (created_at of the last answer that was delivered), one entry per
 * user message. answer = the last model text that did not start another tool, i.e. the end of the turn.
 */
function readTurns(rows, since = '') {
    const out = { turns: [], lastText: null, lastStep: -1, lastAt: '' };
    let turn = null;
    const open = (user) => { turn = { user, answer: null, error: null }; out.turns.push(turn); };
    for (const r of rows) {
        const at = r.created_at || '';
        if (typeof r.step_index === 'number') out.lastStep = r.step_index;
        if (at > out.lastAt) out.lastAt = at;
        if (at <= since) continue;
        if (r.type === 'USER_INPUT') {
            const m = String(r.content || '').match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
            open((m ? m[1] : String(r.content || '')).trim());
        } else if (isModelText(r)) {
            if (!turn) open(null);
            const text = cleanModelText(r.content);
            turn.error = null;
            if (text) out.lastText = text;
            if (text && !(r.tool_calls && r.tool_calls.length)) turn.answer = { text, at };
        } else if (r.type === 'ERROR_MESSAGE') {
            if (!turn) open(null);
            turn.error = { text: String(r.error || r.content || '').trim(), at };
        }
    }
    return out;
}

/**
 * @param {object} o
 * @param {object} o.telegram   bot.telegram
 * @param {string} o.chatId     the private chat with the user
 * @param {object} o.cdp        cdp_controller (not guarded: this module holds the window itself)
 * @param {function} o.port     () => CDP port
 * @param {function} o.t        translation
 * @param {function} o.sendLong (ctx, text, prefix, buttons, replyTo, conversationId) => message ids
 * @param {function} o.toHtml   agent Markdown => Telegram HTML
 * @param {function} [o.react]  (ctx) => shows that a message was seen
 * @param {function} [o.quote]  (ctx) => quoted text to put before the message
 * @param {function} [o.ensureReady] starts the app when it is closed
 * @param {function} [o.isAgentApp] () => false while the bot is switched to the IDE (/app)
 * @param {function} [o.windowTaken] () => text when a work order needs the window for longer, else null
 * @param {function} [o.isBotCommand] (name) => boolean
 * @param {function} [o.onUse] (conversationId) => a chat was written to from its topic
 * @param {function} [o.onActivity] the user wrote something
 */
function createTopics(o) {
    const { telegram, cdp, t } = o;
    const chatId = Number(o.chatId);
    const stateFile = o.stateFile || DEFAULT_STATE_FILE;
    const brainDir = o.brainDir || DEFAULT_BRAIN_DIR;
    const now = o.now || Date.now;
    const pause = o.sleep || sleep;

    // threads: { [conversationId]: { topicId, name, seen, sent, awaiting, card, unpin, askId } }
    let state = { threads: {} };
    const live = new Map(); // conversationId -> { idleSince, mark, misses, tries, cardSince }; not worth saving
    let enabled = false;
    let onScreenCount = 0;
    let timer = null;
    let createPausedUntil = 0;

    // ---------- state ----------
    function load() {
        if (!fs.existsSync(stateFile)) return;
        try {
            state = { threads: {}, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) };
        } catch (e) {
            console.error(`[topics] ${stateFile} is not readable (${e.message}), keeping it as .bad`);
            fs.renameSync(stateFile, `${stateFile}.bad`);
        }
    }

    function save() {
        fs.mkdirSync(path.dirname(stateFile), { recursive: true });
        fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify(state, null, 1));
        fs.renameSync(`${stateFile}.tmp`, stateFile);
    }

    const liveOf = (id) => {
        if (!live.has(id)) live.set(id, {});
        return live.get(id);
    };

    function byTopic(chat, topicId) {
        if (Number(chat) !== chatId || !topicId) return null;
        const hit = Object.entries(state.threads).find(([, th]) => th.topicId === topicId);
        return hit ? hit[0] : null;
    }

    function chatOf(ctx) {
        const msg = ctx?.callbackQuery ? ctx.callbackQuery.message : ctx?.message;
        return byTopic(ctx?.chat?.id, msg?.message_thread_id);
    }

    const getKeyboard = async (id) => (o.keyboard ? Promise.resolve(o.keyboard(id)).catch(() => null) : null);

    // ---------- Telegram ----------
    async function patient(fn) {
        for (let attempt = 1; ; attempt++) {
            try { return await fn(); } catch (e) {
                const wait = e.parameters?.retry_after ?? e.response?.parameters?.retry_after;
                if (!wait || attempt >= 5) throw e;
                await pause((wait + 1) * 1000);
            }
        }
    }
    const call = (method, params) => patient(() => telegram.callApi(method, { chat_id: chatId, ...params }));

    /** Send into the topic of a chat. A topic that was deleted by hand is made again. */
    async function intoTopic(id, fn) {
        const th = state.threads[id];
        try {
            return await patient(() => fn({ message_thread_id: th.topicId }));
        } catch (e) {
            if (!TOPIC_GONE_RE.test(e.message || '')) throw e;
            console.warn(`[topics] topic of ${id.slice(0, 8)} is gone, making a new one`);
            const made = await call('createForumTopic', { name: th.name });
            th.topicId = made.message_thread_id;
            save();
            return patient(() => fn({ message_thread_id: th.topicId }));
        }
    }

    const say = (id, text, opts = {}) => intoTopic(id, (where) => telegram.sendMessage(chatId, text, { ...where, ...opts }));
    const setButtons = (messageId, rows) => telegram
        .editMessageReplyMarkup(chatId, messageId, undefined, { inline_keyboard: rows }).catch(() => {});
    const done = (label) => [[{ text: label, callback_data: 'noop' }]];

    /** Looks like a Telegraf ctx to sendLongMessage, but always writes into the topic of a chat. */
    function topicCtx(id, { silent = false } = {}) {
        const send = (method) => (what, opts = {}) => intoTopic(id, (where) =>
            telegram[method](chatId, what, { ...opts, ...where, ...(silent ? { disable_notification: true } : {}) }));
        return {
            chat: { id: chatId },
            telegram,
            reply: send('sendMessage'),
            replyWithPhoto: send('sendPhoto'),
            replyWithDocument: send('sendDocument'),
        };
    }

    // ---------- the app window ----------
    async function screenShows(id) {
        const screen = await cdp.getScreen(o.port()).catch(() => null);
        return !!screen && screen.threadId === id;
    }

    /** Run fn while the chat is on screen, then put back what was there before. */
    async function onScreen(id, fn) {
        if (o.isAgentApp && !o.isAgentApp()) throw new Error(t('topics.needs_agent_app'));
        const taken = o.windowTaken && o.windowTaken();
        if (taken) throw new Error(taken);
        if (o.ensureReady) await o.ensureReady();
        return uiLock.exclusive(async () => {
            const port = o.port();
            const before = await cdp.getScreen(port).catch(() => null);
            const beforeThread = cdp.getLastResolvedThreadId();
            onScreenCount++;
            try {
                let there = false;
                for (let i = 0; !there && i < 5; i++) {
                    if (i) await pause(1500);
                    if (!(await snapshot())?.chats[id]) continue; // list still loading, or the chat was deleted
                    if (!(await screenShows(id))) await cdp.switchAgentThread(port, '', null, id);
                    there = await screenShows(id);
                }
                if (!there) throw new Error(t('topics.chat_missing'));
                return await fn(port);
            } finally {
                if (before && before.threadId !== id) {
                    await cdp.goToScreen(port, before).catch(e => console.warn(`[topics] could not go back: ${e.message}`));
                }
                cdp.setLastResolvedThreadId(beforeThread);
                onScreenCount--;
            }
        });
    }

    async function snapshot() {
        const snap = await cdp.readAppState(o.port(), snapshotScript(Object.keys(state.threads)));
        return snap && snap.chats ? snap : null;
    }

    // ---------- transcripts ----------
    function rowsOf(id) {
        const dir = path.join(brainDir, id, '.system_generated', 'logs');
        const full = path.join(dir, 'transcript_full.jsonl');
        return readRows(fs.existsSync(full) ? full : path.join(dir, 'transcript.jsonl'));
    }

    // ---------- from the user to the chat ----------
    async function send(id, ctx, text) {
        const th = state.threads[id];
        if (o.react) o.react(ctx);
        // Remember it first: the answer may be there before we are back from the window
        th.sent = [...(th.sent || []), { f: fingerprint(text), id: ctx.message?.message_id || null }].slice(-10);
        th.awaiting = { at: now() };
        save();
        if (o.onUse) o.onUse(id);

        const result = await onScreen(id, async (port) => {
            const card = await cdp.getInteractiveModalState(port).catch(() => null);
            const before = (await snapshot())?.chats[id];
            const target = await cdp.sendViaCDP(card ? stripReplyContextForModal(text) : text, port);
            if (target === 'INVALID_MODAL_OPTION') return 'card';
            if (card) return 'ok';
            for (let i = 0; i < 20; i++) {
                await pause(400);
                const after = (await snapshot())?.chats[id];
                if (before && after && (after.userStep > before.userStep || (after.running && !before.running))) return 'ok';
                if (await cdp.verifyChatMessageSent(port, text, id).catch(() => false)) return 'ok';
            }
            return 'unsure';
        }).catch(e => { th.awaiting = null; save(); throw e; });
        if (result === 'ok') {
            if (th.awaiting) th.awaiting.at = now();
        } else {
            th.awaiting = null;
            save();
            await ctx.reply(t(result === 'card' ? 'error.modal_active' : 'topics.not_confirmed'));
        }
        wake();
    }

    async function stop(id, ctx) {
        const stopped = await onScreen(id, (port) => cdp.stopAgent(port));
        if (stopped) {
            state.threads[id].awaiting = null;
            save();
        }
        const kb = await getKeyboard(id);
        await ctx.reply(t(stopped ? 'stop.stopped' : 'stop.already_stopped'), ...(kb ? [kb] : []));
    }

    async function latest(id, ctx) {
        const { lastText } = readTurns(rowsOf(id));
        const kb = await getKeyboard(id);
        if (!lastText) return ctx.reply(t('latest.no_new'), ...(kb ? [kb] : []));
        const running = (await snapshot())?.chats[id]?.running;
        await o.sendLong(topicCtx(id), (running ? '⏳ ' : '') + lastText, '', kb, ctx.message?.message_id || null, id);
    }

    async function screenshot(id, ctx) {
        if (o.react) o.react(ctx);
        try {
            const buffer = await onScreen(id, (port) => cdp.captureFullIDEScreenshot(port));
            const kb = await getKeyboard(id);
            await topicCtx(id).replyWithPhoto({ source: buffer }, ...(kb ? [kb] : []));
            if (o.react) o.react(ctx, null);
        } catch (e) {
            if (o.react) o.react(ctx, null);
            throw e;
        }
    }

    // ---------- buttons ----------
    async function press(id, ctx, data) {
        const th = state.threads[id];
        const messageId = ctx.callbackQuery.message.message_id;
        const toast = (text, alert = false) => ctx.answerCbQuery(text, { show_alert: alert }).catch(() => {});

        if (data === 'tp_keep' || data === 'tp_del') {
            if (th.unpin !== 'asked') return toast();
            th.askId = null;
            if (data === 'tp_keep') {
                th.unpin = 'kept';
                save();
                await setButtons(messageId, done(t('topics.kept')));
                return toast();
            }
            await toast();
            await call('deleteForumTopic', { message_thread_id: th.topicId })
                .catch(e => { if (!TOPIC_GONE_RE.test(e.message || '')) throw e; });
            delete state.threads[id];
            live.delete(id);
            return save();
        }

        if (!th.card || th.card.done || th.card.msgId !== messageId) {
            await setButtons(messageId, done(t('topics.card_closed')));
            return toast(t('topics.card_closed'), true);
        }

        const outcome = await onScreen(id, async (port) => {
            const shown = await cdp.getInteractiveModalState(port);
            if (!shown) return { note: 'topics.card_closed' };
            // Never answer a question the user has not seen
            const a = lettersOnly(shown.header).slice(0, 80), b = lettersOnly(th.card.header).slice(0, 80);
            if (!a.startsWith(b) && !b.startsWith(a)) return { note: 'topics.card_changed', state: shown };
            const number = (data.match(/^(?:ans|qopt)_(\d+)$/) || [])[1];
            let action;
            if (data.startsWith('qact_')) action = { action: data.slice(5) };
            else if (!number) action = { action: REJECT_WORDS.has(data.slice(4).toLowerCase()) ? 'reject' : 'confirm' };
            else if (shown.isMultiSelect) action = { action: 'toggle', optionIndex: Number(number) };
            else action = { action: 'select_and_continue', optionIndices: [Number(number)] };
            const res = await cdp.interactWithModal(port, action);
            if (!res.ok) return { note: res.reason === 'selection_required' ? 'interactive_modal.select_at_least_one' : 'topics.card_closed', state: shown };
            return { state: res.modalState, sent: !res.modalState };
        });

        if (outcome.sent) {
            th.card.done = true;
            th.awaiting = { at: now() };
            save();
            const label = (ctx.callbackQuery.message.reply_markup?.inline_keyboard || []).flat().find(b => b.callback_data === data)?.text;
            await setButtons(messageId, done(`✅ ${oneLine(label || '', 40)}`));
            wake();
            return toast();
        }
        if (outcome.state) {
            const { text, buttons } = formatModalPrompt(outcome.state, t);
            th.card.header = outcome.state.header || '';
            save();
            await telegram.editMessageText(chatId, messageId, undefined, o.toHtml(text), { parse_mode: 'HTML', ...buttons })
                .catch(e => { if (!/not modified/.test(e.message || '')) throw e; });
        } else {
            th.card.done = true;
            save();
            await setButtons(messageId, done(t('topics.card_closed')));
        }
        return outcome.note ? toast(t(outcome.note), true) : toast();
    }

    // ---------- from the chat to the user ----------
    async function showCard(id, card) {
        const th = state.threads[id];
        const mem = liveOf(id);
        const rows = rowsOf(id);
        const { lastStep } = readTurns(rows);
        mem.cardSince = mem.cardSince || now();
        // What the agent wrote right before the question belongs to it; give the transcript a moment
        if (lastStep < card.step - 1 && now() - mem.cardSince < 8000) return;

        const modal = card.questions && card.questions.length
            ? questionToModal(card.questions)
            : await onScreen(id, (port) => cdp.getInteractiveModalState(port)).catch(() => null);
        const intro = rows.filter(r => r.step_index === card.step - 1 && isModelText(r)).pop();
        const { text, buttons } = modal ? formatModalPrompt(modal, t) : { text: t('topics.card_in_app'), buttons: null };
        const body = [cleanModelText(intro?.content), text].filter(Boolean).join('\n\n');
        const ids = await o.sendLong(topicCtx(id), body, '', buttons, null, id);
        if (!ids.length) return; // next round tries again
        th.card = { step: card.step, msgId: ids[ids.length - 1], header: modal ? modal.header || '' : '', done: !modal };
        mem.cardSince = 0;
        save();
    }

    /** The message from this topic that started a turn, if any. */
    const sentFrom = (th, turn) => (turn.user === null ? null
        : (th.sent || []).filter(m => m.f === fingerprint(turn.user)).pop() || null);

    /** Returns false when the answer should be tried again. */
    async function deliver(id, turn) {
        const th = state.threads[id];
        const mem = liveOf(id);
        // The app may rewrite a message (e.g. "/skill"), then the text does not match but we do wait for it
        const mine = sentFrom(th, turn) || (th.awaiting ? (th.sent || []).slice(-1)[0] : null) || null;
        // Written on the computer: the topic still gets it, but the phone stays quiet
        const fromDesktop = turn.user !== null && !mine;
        const quote = fromDesktop && turn.user ? `> 💻 ${oneLine(turn.user, 200)}\n\n` : '';
        const text = turn.answer ? turn.answer.text : t('topics.agent_error', { error: oneLine(turn.error.text, 500) });
        const kb = await getKeyboard(id);
        const ids = await o.sendLong(topicCtx(id, { silent: fromDesktop }), quote + text, '', kb, mine ? mine.id : null, id);
        if (!ids.length) {
            mem.tries = (mem.tries || 0) + 1;
            if (mem.tries < 3) return false;
            console.error(`[topics] answer of ${id.slice(0, 8)} could not be sent after 3 tries, see /latest`);
        }
        mem.tries = 0;
        th.seen = (turn.answer || turn.error).at;
        th.awaiting = null;
        save();
        return true;
    }

    /** One look at one chat. Returns true while there is something to wait for. */
    async function follow(id, chat) {
        const th = state.threads[id];
        const mem = liveOf(id);
        if (chat.card) {
            if (!th.card || th.card.step !== chat.card.step) await showCard(id, chat.card);
            return true;
        }
        mem.cardSince = 0;
        if (th.card) {
            if (!th.card.done) await setButtons(th.card.msgId, done(t('topics.card_closed')));
            th.card = null;
            save();
        }
        if (chat.running) {
            mem.idleSince = 0;
            if (th.awaiting) call('sendChatAction', { message_thread_id: th.topicId, action: 'typing' }).catch(() => {});
            return true;
        }

        const mark = `${chat.steps}:${chat.modified}`;
        if (!th.awaiting && mem.mark === mark) return false;
        mem.idleSince = mem.idleSince || now();
        const idleFor = now() - Math.max(mem.idleSince, th.awaiting ? th.awaiting.at : 0);
        const { turns, lastStep } = readTurns(rowsOf(id), th.seen);
        const ended = turns.filter(turn => turn.answer || turn.error);
        const complete = lastStep + 1 >= chat.steps;
        if (!complete && idleFor < (ended.length ? ANSWER_WAIT_MS : FLUSH_WAIT_MS)) return true;
        if (ended.length) {
            // Every message from the topic gets its answer; of the work done on the computer only the last one
            for (const turn of ended.filter((x, i) => i === ended.length - 1 || sentFrom(th, x))) {
                if (!await deliver(id, turn)) return true;
            }
        } else if (th.awaiting) {
            if (idleFor < FLUSH_WAIT_MS) return true;
            th.awaiting = null;
            save();
            await say(id, t('ask.done_empty'));
        }
        mem.mark = mark;
        mem.idleSince = 0;
        return false;
    }

    // ---------- pins ----------
    async function openTopic(id, chat) {
        const name = oneLine(chat.name || id.slice(0, 8), 120);
        const made = await call('createForumTopic', { name });
        const { lastAt } = readTurns(rowsOf(id));
        state.threads[id] = {
            topicId: made.message_thread_id,
            name,
            seen: lastAt || new Date(now()).toISOString(), // nothing old is sent
        };
        save();
        const kb = await getKeyboard(id);
        await say(id, t('topics.intro', { name, workspace: chat.workspace || '-' }), {
            disable_notification: true,
            ...(kb || {}),
        });
    }

    async function syncPins(snap) {
        for (const [id, chat] of Object.entries(snap.chats)) {
            const th = state.threads[id];
            if (!th) {
                if (!chat.pinned || now() < createPausedUntil) continue;
                try {
                    await openTopic(id, chat);
                } catch (e) {
                    console.error(`[topics] createForumTopic: ${e.message}`);
                    createPausedUntil = now() + 10 * 60 * 1000;
                    if (!state.createFailed) await telegram.sendMessage(chatId, t('topics.create_failed', { error: e.message })).catch(() => {});
                    state.createFailed = true; // say it once, not every ten minutes
                    save();
                    continue;
                }
                if (state.createFailed) { delete state.createFailed; save(); }
                continue;
            }
            const name = oneLine(chat.name || th.name, 120);
            if (name !== th.name) {
                th.name = name;
                save();
                await call('editForumTopic', { message_thread_id: th.topicId, name })
                    .catch(e => console.warn(`[topics] editForumTopic: ${e.message}`));
            }
        }
        for (const [id, th] of Object.entries(state.threads)) {
            const chat = snap.chats[id];
            const mem = liveOf(id);
            if (chat && chat.pinned) {
                mem.misses = 0;
                if (th.askId) await setButtons(th.askId, done(t('topics.kept')));
                if (th.unpin) { th.unpin = null; th.askId = null; save(); }
                continue;
            }
            if (th.unpin || (!chat && !snap.total)) continue;
            mem.misses = (mem.misses || 0) + 1;
            // The list fills up slowly after the app starts, so a missing chat needs more patience
            if (mem.misses < (chat ? UNPINNED_TICKS : MISSING_TICKS)) continue;
            const sent = await say(id, t('topics.unpinned_ask'), {
                reply_markup: { inline_keyboard: [[
                    { text: t('topics.btn_delete'), callback_data: 'tp_del' },
                    { text: t('topics.btn_keep'), callback_data: 'tp_keep' },
                ]] },
            });
            th.unpin = 'asked';
            th.askId = sent.message_id;
            save();
        }
    }

    // ---------- loop ----------
    async function tick() {
        if (o.isAgentApp && !o.isAgentApp()) return false; // the IDE has its own chats
        const snap = await snapshot();
        if (!snap) return false; // app closed
        await syncPins(snap).catch(e => console.error(`[topics] pins: ${e.message}`));
        let busy = false;
        for (const id of Object.keys(state.threads)) {
            if (!snap.chats[id]) continue;
            try { busy = await follow(id, snap.chats[id]) || busy; } catch (e) { console.error(`[topics] ${id.slice(0, 8)}: ${e.message}`); }
        }
        return busy;
    }

    let ticking = null;
    async function loop() {
        timer = null;
        ticking = tick().catch(e => { console.error(`[topics] ${e.message}`); return false; });
        const busy = await ticking;
        ticking = null;
        if (enabled) schedule(busy ? POLL_BUSY_MS : POLL_IDLE_MS);
    }
    function schedule(ms) {
        clearTimeout(timer);
        timer = setTimeout(loop, ms);
        if (timer.unref) timer.unref();
    }
    /** Look again soon, e.g. after something was sent. */
    function wake() {
        if (enabled && !ticking) schedule(POLL_BUSY_MS);
    }

    // ---------- what index.js uses ----------
    async function start() {
        if (enabled) return;
        await patient(() => telegram.callApi('setMySettings', {
            has_topics_enabled: true, has_topic_sidebar: true, allows_users_to_create_topics: false,
        })).catch(e => {
            console.error(`[topics] setMySettings: ${e.message}`);
            return telegram.sendMessage(chatId, t('topics.settings_failed', { error: e.message })).catch(() => {});
        });
        delete state.createFailed;
        createPausedUntil = 0;
        enabled = true;
        schedule(1000);
    }

    function stopAll() {
        enabled = false;
        clearTimeout(timer);
    }

    function inBackground(ctx, work) {
        Promise.resolve().then(work).catch(e => {
            console.error(`[topics] ${e.stack || e.message}`);
            const text = t('topics.error', { error: e.message === 'no_chat_input' ? t('ask.no_chat_input') : e.message });
            if (ctx.callbackQuery) ctx.answerCbQuery(oneLine(text, 190), { show_alert: true }).catch(() => {});
            else ctx.reply(text).catch(() => {});
        });
    }

    /** Runs before everything else, so no chat-wide flow (login, rename, /wo) can swallow a topic message. */
    async function middleware(ctx, next) {
        const data = ctx.callbackQuery?.data;
        const id = chatOf(ctx);
        if (!id) return next();
        if (data !== undefined) {
            if (!/^(tp_|ans_|qopt_|qact_)/.test(data)) return next();
            if (!enabled) return ctx.answerCbQuery(t('topics.off_note'), { show_alert: true }).catch(() => {});
            return inBackground(ctx, () => press(id, ctx, data));
        }
        if (ctx.message?.text === undefined) return next(); // photos and voice come back through sendFrom()
        if (!enabled) return ctx.reply(t('topics.off_note'));
        if (o.onActivity) o.onActivity();
        const text = ctx.message.text;
        const trimmed = text.trim();
        const command = (trimmed.match(/^\/([a-z0-9_]+)(?:@\w+)?(?=\s|$)/i) || [])[1]?.toLowerCase();
        if (command === 'stop' || /^⏹/u.test(trimmed)) return inBackground(ctx, () => stop(id, ctx));
        if (command === 'latest' || command === 'live' || /^💬/u.test(trimmed)) return inBackground(ctx, () => latest(id, ctx));
        if (command === 'screenshot' || /^📸/u.test(trimmed)) return inBackground(ctx, () => screenshot(id, ctx));
        if (command && o.isBotCommand && o.isBotCommand(command)) return ctx.reply(t('topics.main_chat_only', { command: `/${command}` }));
        if ((command && o.isPassthroughCommand && o.isPassthroughCommand(command)) || /^(📦|🧠|🚀|⚡|🔴|🛡️|🔒)/u.test(trimmed)) {
            return next();
        }
        if (o.hasPendingFlow && o.hasPendingFlow(ctx)) return next();
        return inBackground(ctx, () => send(id, ctx, ((o.quote && o.quote(ctx)) || '') + text));
    }

    load();
    return {
        middleware,
        start,
        stop: stopAll,
        isEnabled: () => enabled,
        count: () => Object.keys(state.threads).length,
        /** Topic id of a chat, or null when the chat has no (working) topic. */
        topicOf: (id) => (enabled && state.threads[id] ? state.threads[id].topicId : null),
        /** Conversation id of a Telegram ctx when inside an active topic, else null. */
        chatOf: (ctx) => (enabled ? chatOf(ctx) : null),
        /** Last synced title of a tracked conversation, or null. */
        nameOf: (id) => (state.threads[id] ? state.threads[id].name : null),
        /** Run fn(port) while conversation `id` is brought on screen under uiLock, then restore the window. */
        withChat: (id, fn) => onScreen(id, fn),
        /** True while a topic has its chat in front; the bot's own "active chat" must not follow it. */
        isOnScreen: () => onScreenCount > 0,
        /** Sends text built elsewhere (photo, voice, slash command). Returns false when ctx is not in a topic. */
        async sendFrom(ctx, text) {
            const id = chatOf(ctx);
            if (!id) return false;
            if (!enabled) await ctx.reply(t('topics.off_note'));
            else await send(id, ctx, text);
            return true;
        },
        /** Telegraf-like ctx that writes into the topic of a chat, or null when it has none. */
        ctxFor: (id) => (enabled && state.threads[id] ? topicCtx(id) : null),
        tick,
    };
}

module.exports = { createTopics, readTurns, questionToModal, snapshotScript };

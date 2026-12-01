const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WorkOrders } = require('../src/work_orders/core');
const desks = require('../src/work_orders/desks');
const { s } = require('../src/work_orders/strings');
const { createStandaloneHandlers } = require('../src/work_orders/runner');

function makeStandaloneEnv({ agentWorking = false, lastUserMsgAge = 10 * 60 * 1000, options = {} } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agts-wo-standalone-'));
    let clock = 1000000;
    let agentIsWorking = agentWorking;
    let lastUserMessageAt = clock - lastUserMsgAge;
    const sent = [];
    const notes = [];
    const threadSwitches = [];
    const workspaceSwitches = [];
    let newChatCount = 0;
    let currentThread = { id: 'user-chat-orig', name: 'My Chat', workspace: 'user-workspace' };

    const deps = {
        now: () => clock,
        sleep: async (ms) => { clock += ms; await new Promise(r => setImmediate(r)); },
        listDeskWindows: async () => [],
        openDeskWindow: async (desk, deskDir) => {
            const originalThread = { ...currentThread };
            const wsName = desks.deskFolderName(desk);
            workspaceSwitches.push(wsName);

            const cfg = desks.readDeskConfig(dir, desk);
            let threadId = cfg.threadId || null;
            let switched = false;

            if (threadId) {
                if (threadId === 'valid-thread-id') {
                    switched = true;
                    currentThread = { id: threadId, name: desk, workspace: wsName };
                    threadSwitches.push(threadId);
                }
            }

            if (!switched) {
                if (threadId) {
                    deps.notify({ text: s('thread_lost_new', { desk }) });
                }
                newChatCount++;
                threadId = null;
                currentThread = null; // simulate on new chat
            }

            return { desk, deskDir, originalThread, threadId, isNewThread: !switched };
        },
        sendToWindow: async (win, text) => {
            sent.push({ desk: win.desk, text });
            if (win.isNewThread || !win.threadId) {
                // simulate standalone assigning thread id on first prompt
                win.threadId = `conv-${win.desk}-new`;
                win.isNewThread = false;
                currentThread = { id: win.threadId, name: win.desk, workspace: desks.deskFolderName(win.desk) };
                const cfg = desks.readDeskConfig(dir, win.desk);
                cfg.threadId = win.threadId;
                desks.writeDeskConfig(dir, win.desk, cfg);
            }
            const m = text.match(/write your final answer to this file: `([^`]+)`/);
            if (m && !text.includes('FAIL_MANUALLY')) {
                fs.writeFileSync(m[1], 'STATUS: done\nFinished successfully');
            }
        },
        closeWindow: async () => {},
        checkAgent: async () => ({ working: !agentIsWorking }),
        stopAgent: async () => { agentIsWorking = false; },
        canDispatch: async () => {
            if (agentIsWorking) return false;
            const idleMs = 5 * 60 * 1000;
            if (lastUserMessageAt > 0 && (clock - lastUserMessageAt) < idleMs) return false;
            return true;
        },
        afterOrder: async (order, win) => {
            if (!win || !win.originalThread) return;
            const { id, name, workspace } = win.originalThread;
            if (deps.failRestore) {
                deps.notify({ text: s('cant_return_chat') });
                return;
            }
            if (id) {
                threadSwitches.push(id);
                currentThread = { id, name, workspace };
            } else if (workspace) {
                workspaceSwitches.push(workspace);
            }
        },
        notify: (msg) => notes.push(msg),
    };

    const wo = new WorkOrders({
        dir,
        deps,
        options: {
            maxConcurrent: 1,
            resultSettleMs: 100,
            ...options,
        },
    });

    const drop = (name, text) => fs.writeFileSync(path.join(dir, 'inbox', name), text);
    const settle = async () => { await Promise.all([...wo.running]); };

    return {
        dir,
        wo,
        deps,
        sent,
        notes,
        threadSwitches,
        workspaceSwitches,
        getCurrentThread: () => currentThread,
        getNewChatCount: () => newChatCount,
        setAgentWorking: (v) => { agentIsWorking = v; },
        setUserMessageAge: (ageMs) => { lastUserMessageAt = clock - ageMs; },
        advanceClock: (ms) => { clock += ms; },
        drop,
        settle,
    };
}

async function runTests() {
    console.log('🧪 Running Work Orders Standalone backend tests...');

    // 1. Non-collision: Agent busy prevents dispatch
    {
        const env = makeStandaloneEnv({ agentWorking: true });
        env.drop('busy1.md', '---\ndesk: test-desk\n---\nDo work');
        await env.wo.tick();
        assert.strictEqual(env.sent.length, 0, 'Order must not start when agent is working');
        assert.strictEqual(env.wo.orders.get('busy1').status, 'queued');

        // Once agent becomes idle, dispatch starts
        env.setAgentWorking(false);
        await env.wo.dispatch();
        await env.settle();
        assert.strictEqual(env.sent.length, 1, 'Order starts once agent is idle');
        assert.strictEqual(env.wo.orders.get('busy1').status, 'done');
        console.log('  ✅ Non-collision: agent busy check passed');
    }

    // 2. Non-collision: User activity within 5 minutes prevents dispatch
    {
        const env = makeStandaloneEnv({ lastUserMsgAge: 2 * 60 * 1000 }); // user sent message 2 mins ago
        env.drop('user_active.md', '---\ndesk: test-desk\n---\nDo work');
        await env.wo.tick();
        assert.strictEqual(env.sent.length, 0, 'Order must not start if user messaged within 5 min');
        assert.strictEqual(env.wo.orders.get('user_active').status, 'queued');

        // Advance time by 4 minutes (now 6 minutes since user message)
        env.advanceClock(4 * 60 * 1000);
        await env.wo.dispatch();
        await env.settle();
        assert.strictEqual(env.sent.length, 1, 'Order starts after 5 minutes of user inactivity');
        assert.strictEqual(env.wo.orders.get('user_active').status, 'done');
        console.log('  ✅ Non-collision: 5-minute idle rule passed');
    }

    // 3. Non-collision: Single concurrent order in standalone mode (maxConcurrent = 1)
    {
        let releaseOrder1;
        const gate = new Promise(r => { releaseOrder1 = r; });
        const env = makeStandaloneEnv({
            options: { maxConcurrent: 1 },
        });

        // Override sendToWindow for slow execution
        const origSend = env.deps.sendToWindow;
        env.deps.sendToWindow = async (win, text) => {
            await origSend(win, text);
            if (win.desk === 'desk-one') {
                await gate;
            }
        };

        env.drop('c1.md', '---\ndesk: desk-one\n---\nOrder 1');
        env.drop('c2.md', '---\ndesk: desk-two\n---\nOrder 2');

        await env.wo.tick();
        assert.strictEqual(env.wo.running.size, 1, 'Only one order may run at a time');
        assert.strictEqual(env.wo.orders.get('c1').status, 'running');
        assert.strictEqual(env.wo.orders.get('c2').status, 'queued');

        // Release order 1 and dispatch again
        releaseOrder1();
        await env.settle();
        assert.strictEqual(env.wo.orders.get('c1').status, 'done');

        await env.wo.dispatch();
        await env.settle();
        assert.strictEqual(env.wo.orders.get('c2').status, 'done');
        console.log('  ✅ Non-collision: single concurrent order limit passed');
    }

    // 4. Chat restoration: Restores original thread after order finishes
    {
        const env = makeStandaloneEnv();
        assert.strictEqual(env.getCurrentThread().id, 'user-chat-orig');

        env.drop('restore1.md', '---\ndesk: qa-desk\n---\nRun QA');
        await env.wo.tick();
        await env.settle();

        assert.strictEqual(env.wo.orders.get('restore1').status, 'done');
        assert.strictEqual(env.getCurrentThread().id, 'user-chat-orig', 'Must restore original user thread after completion');
        assert(env.threadSwitches.includes('user-chat-orig'), 'thread switch called with original thread ID');
        console.log('  ✅ Chat restoration: returned to original chat passed');
    }

    // 5. Chat restoration failure warning
    {
        const env = makeStandaloneEnv();
        env.deps.failRestore = true;

        env.drop('restore_fail.md', '---\ndesk: qa-desk\n---\nRun QA');
        await env.wo.tick();
        await env.settle();

        const warn = env.notes.find(n => n.text.includes(s('cant_return_chat')));
        assert(warn, 'Warning notification sent when returning to chat fails');
        console.log('  ✅ Chat restoration: warning on failure passed');
    }

    // 6. Lost chat: Thread ID missing or invalid -> triggers new chat and updates desk.json
    {
        const env = makeStandaloneEnv();
        // Seed desk with invalid/lost thread ID
        desks.ensureDesk(env.dir, 'lost-desk');
        desks.writeDeskConfig(env.dir, 'lost-desk', { approval: 'auto', threadId: 'deleted-conv-uuid' });

        env.drop('lost1.md', '---\ndesk: lost-desk\n---\nFind something');
        await env.wo.tick();
        await env.settle();

        // 1. Notified user about lost chat
        const lostNote = env.notes.find(n => n.text.includes('lost-desk') && (n.text.includes('bulunamadı') || n.text.includes('not found')));
        assert(lostNote, 'User notified about lost chat');

        // 2. Triggered new chat
        assert(env.getNewChatCount() > 0, 'New chat triggered');

        // 3. Updated desk.json with new thread ID
        const updatedCfg = desks.readDeskConfig(env.dir, 'lost-desk');
        assert.strictEqual(updatedCfg.threadId, 'conv-lost-desk-new', 'desk.json updated with newly generated threadId');
        assert.strictEqual(env.wo.orders.get('lost1').status, 'done');
        console.log('  ✅ Lost chat: fallback to new chat and desk.json update passed');
    }

    // 7. Message Queue & /wo_stop
    {
        const env = makeStandaloneEnv();
        let stopCalled = false;
        env.deps.stopAgent = async () => { stopCalled = true; };

        // Override sendToWindow to simulate a long task
        let waitAgent;
        const gate = new Promise(r => { waitAgent = r; });
        env.deps.sendToWindow = async (win, text) => {
            await waitAgent;
        };

        env.drop('stop1.md', '---\ndesk: long-job\ntimeout: 30\n---\nFAIL_MANUALLY');
        await env.wo.tick();

        assert.strictEqual(env.wo.orders.get('stop1').status, 'running');

        // /wo_stop called
        const stopped = env.wo.stopActiveOrder('stopped by user via /wo_stop');
        assert(stopped, 'stopActiveOrder returns the stopped order');
        assert.strictEqual(stopped.id, 'stop1');
        assert(stopCalled, 'stopAgent dependency called');

        waitAgent();
        await env.settle();

        const order = env.wo.orders.get('stop1');
        assert.strictEqual(order.status, 'failed');
        assert.strictEqual(order.reason, 'stopped by user via /wo_stop');
        assert.strictEqual(env.getCurrentThread().id, 'user-chat-orig', 'Chat restored after /wo_stop');
        console.log('  ✅ User control: /wo_stop stops order, fails cleanly, and restores chat passed');
    }

    // 8. User message queue logic in index.js manager
    {
        const mockBot = {
            command: (name, fn) => { mockBot.commands[name] = fn; },
            action: () => {},
            use: () => {},
            telegram: { sendMessage: async () => {} },
            commands: {},
        };
        const chatIds = [123];

        // Test startWorkOrders returns manager with message queue methods
        const { startWorkOrders } = require('../src/work_orders');
        const prevEnv = process.env.WORK_ORDERS_BACKEND;
        process.env.WORK_ORDERS_BACKEND = 'standalone';

        const manager = startWorkOrders(mockBot, chatIds);
        assert(manager, 'startWorkOrders must return manager');
        assert.strictEqual(typeof manager.isOrderRunning, 'function');
        assert.strictEqual(typeof manager.queueUserMessage, 'function');
        assert.strictEqual(typeof manager.recordUserActivity, 'function');
        assert.strictEqual(typeof manager.setMessageProcessor, 'function');

        // Queue user message when order is running
        assert.strictEqual(manager.isOrderRunning(), false);
        assert.strictEqual(manager.getQueuedCount(), 0);

        const processed = [];
        manager.setMessageProcessor(async (item) => {
            processed.push(item.query);
        });

        // Simulate incoming message while order is running
        // Force active order state for test
        const childMsgHandler = (msg) => {}; // child mocked
        manager.queueUserMessage({ query: 'Hello agent 1' });
        manager.queueUserMessage({ query: 'Hello agent 2' });
        assert.strictEqual(manager.getQueuedCount(), 2);

        // When /wo_stop command is invoked without active order
        const replies = [];
        const fakeCtx = { reply: async (t) => { replies.push(t); } };
        await mockBot.commands.wo_stop(fakeCtx);
        assert.strictEqual(replies[0], s('no_running_order'));

        manager.stop();
        if (prevEnv !== undefined) process.env.WORK_ORDERS_BACKEND = prevEnv;
        else delete process.env.WORK_ORDERS_BACKEND;
        console.log('  ✅ Manager: user message queue and /wo_stop command passed');
    }

    // 9. Runner standalone handlers: fails and notifies Telegram if thread ID stays stale (e.g. 986efd35...)
    {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agts-wo-verify-stale-'));
        const notes = [];
        const staleId = '986efd35-c0a8-4b08-9719-333580341aad';
        let activeThread = { id: staleId, name: 'Old Chat', workspace: 'other' };

        const handlers = createStandaloneHandlers({
            dir,
            port: 9333,
            getActiveThreadInfo: async () => activeThread,
            switchStandaloneWorkspace: async () => true,
            switchAgentThread: async () => true,
            triggerNewChat: async () => {
                // Simulate new chat composer screen where URL has no /c/<uuid>,
                // but buggy getActiveThreadInfo after send returns old staleId
                activeThread = { id: null, name: null, workspace: 'wo-yzturkey-gelistirme' };
                return true;
            },
            dismissPopups: async () => 0,
            sendViaCDP: async () => {
                // Buggy scenario: new chat was never created and old staleId comes back
                activeThread = { id: staleId, name: 'Old Chat', workspace: 'wo-yzturkey-gelistirme' };
            },
            verifyChatMessageSent: async () => true,
            notify: (msg) => notes.push(msg),
            sleep: async () => {},
            verifyAttempts: 3,
            verifyIntervalMs: 1,
        });

        const wo = new WorkOrders({
            dir,
            deps: {
                listDeskWindows: async () => [],
                openDeskWindow: handlers.openStandaloneDesk,
                sendToWindow: handlers.sendToStandaloneWindow,
                closeWindow: async () => {},
                checkAgent: handlers.checkStandaloneAgent,
                afterOrder: handlers.afterStandaloneOrder,
                notify: (msg) => notes.push(msg),
                sleep: async () => {},
            },
            options: { maxConcurrent: 1, resultSettleMs: 10 },
        });

        fs.writeFileSync(
            path.join(dir, 'inbox', 'first-order.md'),
            '---\ndesk: yzturkey-gelistirme\n---\nImplement automatic work orders'
        );
        await wo.tick();
        await Promise.all([...wo.running]);

        const order = wo.orders.get('first-order');
        assert.strictEqual(order.status, 'failed', 'Order must fail when thread ID does not change');
        assert(order.reason.includes('chat thread verification failed'), `Unexpected reason: ${order.reason}`);

        const cfg = desks.readDeskConfig(dir, 'yzturkey-gelistirme');
        assert(!cfg.threadId, 'Stale threadId must NOT be written to desk.json');

        const failNote = notes.find(n => n.text.includes('❌ Work order first-order') && n.text.includes('failed'));
        assert(failNote, 'Telegram failure notification must be sent');
        console.log('  ✅ Verification: stale thread ID fails order, protects desk.json, and notifies Telegram');
    }

    // 10. Runner standalone handlers: fails and notifies Telegram if sent message does not appear in chat
    {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agts-wo-verify-msg-'));
        const notes = [];
        let activeThread = { id: 'user-orig-uuid', name: 'User Chat', workspace: 'main' };

        const handlers = createStandaloneHandlers({
            dir,
            port: 9333,
            getActiveThreadInfo: async () => activeThread,
            switchStandaloneWorkspace: async () => true,
            switchAgentThread: async () => true,
            triggerNewChat: async () => {
                activeThread = { id: null, name: null, workspace: 'wo-yzturkey-gelistirme' };
                return true;
            },
            dismissPopups: async () => 0,
            sendViaCDP: async () => {
                // Thread ID changed, but message text never appeared in chat DOM/transcript
                activeThread = { id: 'new-desk-uuid-1234', name: 'New Chat', workspace: 'wo-yzturkey-gelistirme' };
            },
            verifyChatMessageSent: async () => false,
            notify: (msg) => notes.push(msg),
            sleep: async () => {},
            verifyAttempts: 3,
            verifyIntervalMs: 1,
        });

        const wo = new WorkOrders({
            dir,
            deps: {
                listDeskWindows: async () => [],
                openDeskWindow: handlers.openStandaloneDesk,
                sendToWindow: handlers.sendToStandaloneWindow,
                closeWindow: async () => {},
                checkAgent: handlers.checkStandaloneAgent,
                afterOrder: handlers.afterStandaloneOrder,
                notify: (msg) => notes.push(msg),
                sleep: async () => {},
            },
            options: { maxConcurrent: 1, resultSettleMs: 10 },
        });

        fs.writeFileSync(
            path.join(dir, 'inbox', 'missing-msg.md'),
            '---\ndesk: yzturkey-gelistirme\n---\nImplement automatic work orders'
        );
        await wo.tick();
        await Promise.all([...wo.running]);

        const order = wo.orders.get('missing-msg');
        assert.strictEqual(order.status, 'failed', 'Order must fail when sent message does not appear in chat');
        assert(order.reason.includes('did not appear in chat'), `Unexpected reason: ${order.reason}`);

        const cfg = desks.readDeskConfig(dir, 'yzturkey-gelistirme');
        assert(!cfg.threadId, 'Unverified threadId must NOT be written to desk.json');

        const failNote = notes.find(n => n.text.includes('❌ Work order missing-msg') && n.text.includes('failed'));
        assert(failNote, 'Telegram failure notification must be sent');
        console.log('  ✅ Verification: missing message in chat fails order and notifies Telegram');
    }

    // 11. Runner standalone handlers: succeeds and writes threadId when thread ID changes AND message appears
    {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agts-wo-verify-ok-'));
        const notes = [];
        let activeThread = { id: 'user-orig-uuid', name: 'User Chat', workspace: 'main' };
        let activeModel = 'Claude Opus 5.5 (High)';
        let lastSentText = '';

        const handlers = createStandaloneHandlers({
            dir,
            port: 9333,
            getActiveThreadInfo: async () => activeThread,
            switchStandaloneWorkspace: async () => true,
            switchAgentThread: async (_port, _name, _ws, targetId) => {
                activeThread = { id: targetId, name: 'Restored', workspace: 'main' };
                return true;
            },
            triggerNewChat: async () => {
                activeThread = { id: null, name: null, workspace: 'wo-yzturkey-gelistirme' };
                return true;
            },
            dismissPopups: async () => 0,
            getCurrentModel: async () => activeModel,
            selectModel: async (_port, m) => { activeModel = m; return true; },
            sendViaCDP: async (text) => {
                assert.strictEqual(activeModel, 'Gemini 3.8 Flash (Low)', 'Order model must be selected before sending prompt');
                lastSentText = text;
                activeThread = { id: 'brand-new-thread-uuid', name: 'Work Order', workspace: 'wo-yzturkey-gelistirme' };
                const m = text.match(/write your final answer to this file: `([^`]+)`/);
                if (m) fs.writeFileSync(m[1], 'STATUS: done\nVerified!');
            },
            verifyChatMessageSent: async (_port, snippet, expectedThreadId) => {
                return expectedThreadId === 'brand-new-thread-uuid' && lastSentText.includes(snippet);
            },
            notify: (msg) => notes.push(msg),
            sleep: async () => {},
            verifyAttempts: 3,
            verifyIntervalMs: 1,
        });

        const wo = new WorkOrders({
            dir,
            deps: {
                listDeskWindows: async () => [],
                openDeskWindow: handlers.openStandaloneDesk,
                selectModel: handlers.selectStandaloneModel,
                sendToWindow: handlers.sendToStandaloneWindow,
                closeWindow: async () => {},
                checkAgent: handlers.checkStandaloneAgent,
                afterOrder: handlers.afterStandaloneOrder,
                notify: (msg) => notes.push(msg),
                sleep: async () => {},
            },
            options: { maxConcurrent: 1, resultSettleMs: 10 },
        });

        fs.writeFileSync(
            path.join(dir, 'inbox', 'good-order.md'),
            '---\ndesk: yzturkey-gelistirme\nmodel: "Gemini 3.8 Flash (Low)"\n---\nImplement automatic work orders'
        );
        await wo.tick();
        await Promise.all([...wo.running]);

        const order = wo.orders.get('good-order');
        assert.strictEqual(order.status, 'done', 'Order must succeed when thread ID changed and message is verified');

        const cfg = desks.readDeskConfig(dir, 'yzturkey-gelistirme');
        assert.strictEqual(cfg.threadId, 'brand-new-thread-uuid', 'Verified new threadId saved to desk.json');
        assert.strictEqual(activeThread.id, 'user-orig-uuid', 'Original user chat restored after completion');
        assert.strictEqual(activeModel, 'Claude Opus 5.5 (High)', 'Original user model restored after completion');
        console.log('  ✅ Verification: new thread ID + model switch/restore + visible message saves desk.json and completes order');
    }

    // 12. Restart while Standalone order is running: state.json holds originalThread + originalModel,
    //     constructor notifies Telegram of interrupted/failed order, and first tick restores session & model.
    {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agts-wo-restart-restore-'));
        let activeThread = { id: 'user-orig-uuid', name: 'User Chat', workspace: 'main-proj' };
        let activeModel = 'Claude Opus 5.5 (High)';
        let releaseFirstRun;
        const holdGate = new Promise(r => { releaseFirstRun = r; });

        const handlers1 = createStandaloneHandlers({
            dir,
            port: 9333,
            getActiveThreadInfo: async () => activeThread,
            switchStandaloneWorkspace: async () => true,
            switchAgentThread: async () => true,
            triggerNewChat: async () => {
                activeThread = { id: null, name: null, workspace: 'wo-ops' };
                return true;
            },
            dismissPopups: async () => 0,
            getCurrentModel: async () => activeModel,
            selectModel: async (_port, m) => { activeModel = m; return true; },
            sendViaCDP: async () => {
                activeThread = { id: 'desk-ops-uuid', name: 'Ops Order', workspace: 'wo-ops' };
            },
            verifyChatMessageSent: async () => true,
            notify: () => {},
            sleep: async () => {},
            verifyAttempts: 2,
            verifyIntervalMs: 1,
        });

        const wo1 = new WorkOrders({
            dir,
            deps: {
                listDeskWindows: async () => [],
                openDeskWindow: handlers1.openStandaloneDesk,
                selectModel: handlers1.selectStandaloneModel,
                sendToWindow: handlers1.sendToStandaloneWindow,
                closeWindow: async () => {},
                notify: () => {},
                sleep: () => holdGate, // hold inside _waitForResult to simulate sudden restart while running
            },
            options: { maxConcurrent: 1, resultSettleMs: 10 },
        });

        fs.writeFileSync(
            path.join(dir, 'inbox', 'interrupted-1.md'),
            '---\ndesk: ops\nmodel: "Gemini 3.8 Flash (Low)"\n---\nLong running job'
        );
        await wo1.tick();
        // Wait briefly for openDeskWindow + selectModel + sendToWindow to complete before _waitForResult sleeps
        for (let i = 0; i < 20 && activeThread.id !== 'desk-ops-uuid'; i++) {
            await new Promise(r => setImmediate(r));
        }
        assert.strictEqual(activeThread.id, 'desk-ops-uuid', 'Standalone switched to desk thread');
        assert.strictEqual(activeModel, 'Gemini 3.8 Flash (Low)', 'Standalone switched to desk model');

        const savedState = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
        assert.strictEqual(savedState.orders.length, 1);
        assert.deepStrictEqual(savedState.orders[0].originalThread, {
            id: 'user-orig-uuid',
            name: 'User Chat',
            workspace: 'main-proj',
        }, 'originalThread persisted in state.json');
        assert.strictEqual(savedState.orders[0].originalModel, 'Claude Opus 5.5 (High)', 'originalModel persisted in state.json');

        // Simulate runner restart with fresh handlers and WorkOrders reading state.json from disk
        const restartNotes = [];
        let afterOrderCalls = 0;
        let capturedOrigThread = null;
        const handlers2 = createStandaloneHandlers({
            dir,
            port: 9333,
            getActiveThreadInfo: async () => activeThread,
            switchStandaloneWorkspace: async () => true,
            switchAgentThread: async (_port, _name, _ws, targetId) => {
                activeThread = { id: targetId, name: 'User Chat', workspace: 'main-proj' };
                return true;
            },
            getCurrentModel: async () => activeModel,
            selectModel: async (_port, m) => { activeModel = m; return true; },
            notify: (m) => restartNotes.push(m),
            sleep: async () => {},
        });

        const wo2 = new WorkOrders({
            dir,
            deps: {
                listDeskWindows: async () => [],
                openDeskWindow: handlers2.openStandaloneDesk,
                selectModel: handlers2.selectStandaloneModel,
                sendToWindow: handlers2.sendToStandaloneWindow,
                closeWindow: async () => {},
                afterOrder: async (order, win) => {
                    afterOrderCalls += 1;
                    capturedOrigThread = (win && win.originalThread) || order.originalThread;
                    await handlers2.afterStandaloneOrder(order, win);
                },
                notify: (m) => restartNotes.push(m),
                sleep: async () => {},
            },
            options: { maxConcurrent: 1, resultSettleMs: 10 },
        });

        assert.strictEqual(wo2.orders.get('interrupted-1').status, 'failed');
        assert.strictEqual(restartNotes.length, 1, 'Restart must notify Telegram about interrupted running order');
        assert(
            restartNotes[0].text.includes('interrupted-1') && restartNotes[0].text.includes('failed'),
            `Unexpected notification text: ${restartNotes[0].text}`
        );
        assert.strictEqual(afterOrderCalls, 0, 'Constructor stays synchronous; afterOrder awaits first tick');

        await wo2.tick();
        assert.strictEqual(afterOrderCalls, 1, 'First tick calls afterOrder once');
        assert.deepStrictEqual(capturedOrigThread, {
            id: 'user-orig-uuid',
            name: 'User Chat',
            workspace: 'main-proj',
        });
        assert.strictEqual(activeThread.id, 'user-orig-uuid', 'User chat restored on first tick after restart');
        assert.strictEqual(activeModel, 'Claude Opus 5.5 (High)', 'User model restored on first tick after restart');

        await wo2.tick();
        assert.strictEqual(afterOrderCalls, 1, 'Subsequent ticks do not re-run interrupted restoration');

        // Clean up the suspended wo1 promise cleanly without side effects
        wo1.deps.afterOrder = undefined;
        wo1.orders.get('interrupted-1').aborted = true;
        releaseFirstRun();
        await Promise.allSettled([...wo1.running]);
        console.log('  ✅ Restart recovery: Telegram notified and Standalone chat/model restored on first tick');
    }

    // 13. Runner crash flushes queued user messages & resets restart counter after 10 min uptime
    {
        const { EventEmitter } = require('events');
        const { startWorkOrders } = require('../src/work_orders');
        const prevBackend = process.env.WORK_ORDERS_BACKEND;
        process.env.WORK_ORDERS_BACKEND = 'standalone';

        let fakeNow = 1000;
        const children = [];
        const forkOptions = [];
        const scheduledDelays = [];
        let pendingSpawn = null;
        const sentAlerts = [];

        const mockBot = {
            command: () => {},
            action: () => {},
            use: () => {},
            telegram: { sendMessage: async (_id, text) => { sentAlerts.push(text); } },
        };

        try {
            const mgr = startWorkOrders(mockBot, [123], {
                now: () => fakeNow,
                forkFn: (_file, _args, opts) => {
                    forkOptions.push(opts);
                    const ch = new EventEmitter();
                    ch.connected = true;
                    ch.send = () => {};
                    ch.kill = () => {};
                    children.push(ch);
                    return ch;
                },
                setTimeoutFn: (fn, delay) => {
                    scheduledDelays.push(delay);
                    pendingSpawn = fn;
                },
            });

            assert.strictEqual(forkOptions[0].windowsHide, true, 'Runner must be forked with windowsHide so no console window opens on Windows');

            const flushed = [];
            mgr.setMessageProcessor(async (item) => { flushed.push(item.query); });

            // Simulate running order + queued user messages, then sudden child exit
            children[0].emit('message', { type: 'order_started', order: { id: 'o-crash', desk: 'ops' } });
            assert.strictEqual(mgr.isOrderRunning(), true);
            mgr.queueUserMessage({ query: 'Queued 1' });
            mgr.queueUserMessage({ query: 'Queued 2' });
            assert.strictEqual(mgr.getQueuedCount(), 2);

            fakeNow += 5000; // crashed after only 5s (< 10 min)
            children[0].emit('exit', 1);
            await new Promise(r => setImmediate(r));

            assert.strictEqual(mgr.isOrderRunning(), false, 'activeOrders cleared on exit');
            assert.deepStrictEqual(flushed, ['Queued 1', 'Queued 2'], 'Queued user messages flushed on runner crash');
            assert.strictEqual(scheduledDelays[0], 5000, 'First restart scheduled at 5s');

            // Crash 3 more times quickly (restarts reaches 4 -> delays 10s, 15s, 20s)
            for (let k = 0; k < 3; k++) {
                pendingSpawn();
                fakeNow += 1000;
                children[children.length - 1].emit('exit', 1);
            }
            assert.deepStrictEqual(scheduledDelays, [5000, 10000, 15000, 20000]);

            // Next child lives for 11 minutes (>= 10 min), then exits: restarts must reset to 0 -> 1 (delay 5000, NOT permanent stop!)
            pendingSpawn();
            fakeNow += 11 * 60 * 1000;
            children[children.length - 1].emit('exit', 1);
            assert.strictEqual(sentAlerts.length, 0, 'Must NOT hit 5-restart permanent stop after 10+ min healthy run');
            assert.strictEqual(scheduledDelays[scheduledDelays.length - 1], 5000, 'Restart counter reset to 1 (5s backoff) after >=10m uptime');

            mgr.stop();
        } finally {
            if (prevBackend === undefined) delete process.env.WORK_ORDERS_BACKEND;
            else process.env.WORK_ORDERS_BACKEND = prevBackend;
        }
        console.log('  ✅ Runner exit queue flush & 10-minute restart counter reset passed');
    }

    console.log('✅ All Work Orders Standalone backend tests passed successfully!');
}

runTests().catch((err) => {
    console.error('❌ Test failed:', err);
    process.exit(1);
});

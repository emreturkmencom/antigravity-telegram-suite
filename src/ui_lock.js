/**
 * Who may use the Antigravity window right now.
 *
 * The app has one window. A topic has to bring its own chat to the front for a few
 * seconds to send a message or press a button. Everything else in the bot reads or
 * clicks "the chat on screen", so it must not run during those seconds.
 *
 * - exclusive(fn): used by topics. Waits until nobody uses the window, then has it alone.
 * - shared(fn):    used by the rest of the bot. These never wait for each other, only for
 *                  an exclusive user. Without topics nothing ever waits.
 */

const EXCLUSIVE_WAIT_MS = 60000; // a hung call must not block topics for ever
const EXCLUSIVE_HOLD_MS = 90000; // ... and a hung topic must not block the bot

let sharedCount = 0;
let sharedDrained = null; // resolver of the exclusive user that waits for sharedCount 0
let chain = Promise.resolve(); // exclusive users run one after another, in order
let current = null; // promise while an exclusive user waits for or holds the window

function limit(promise, ms, onTimeout) {
    let timer;
    const timeout = new Promise((resolve, reject) => { timer = setTimeout(() => onTimeout(resolve, reject), ms); });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Returns a release function. Prefer shared(fn) where possible. */
async function enterShared() {
    while (current) await current;
    sharedCount++;
    let released = false;
    return () => {
        if (released) return;
        released = true;
        sharedCount--;
        if (sharedCount === 0 && sharedDrained) sharedDrained();
    };
}

async function shared(fn) {
    const release = await enterShared();
    try { return await fn(); } finally { release(); }
}

function exclusive(fn, { waitMs = EXCLUSIVE_WAIT_MS, holdMs = EXCLUSIVE_HOLD_MS } = {}) {
    const run = chain.then(async () => {
        let free;
        current = new Promise(resolve => { free = resolve; });
        try {
            if (sharedCount > 0) {
                await limit(new Promise(resolve => { sharedDrained = resolve; }), waitMs, (resolve) => {
                    console.warn(`[ui-lock] ${sharedCount} call(s) still use the window after ${waitMs}ms, going on`);
                    resolve();
                });
                sharedDrained = null;
            }
            return await limit(Promise.resolve().then(fn), holdMs, (_, reject) => reject(new Error('window_timeout')));
        } finally {
            sharedDrained = null;
            current = null;
            free();
        }
    });
    chain = run.catch(() => {});
    return run;
}

/** Copy of `api` whose named async functions run as shared users of the window. */
function guard(api, names) {
    const out = { ...api };
    for (const name of names) {
        const fn = api[name];
        if (typeof fn !== 'function') throw new Error(`[ui-lock] no such function: ${name}`);
        out[name] = (...args) => shared(() => fn(...args));
    }
    return out;
}

module.exports = { shared, exclusive, enterShared, guard };

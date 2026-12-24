const assert = require('assert');
const { shared, exclusive, enterShared, guard } = require('../src/ui_lock');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function run() {
    // Shared users never wait for each other
    let t0 = Date.now();
    await Promise.all([1, 2, 3].map(() => shared(() => sleep(60))));
    assert(Date.now() - t0 < 150, 'shared users must run side by side');

    // An exclusive user waits for running shared users, new shared users wait for it, order is kept
    const log = [];
    const a = shared(async () => { log.push('a+'); await sleep(40); log.push('a-'); });
    const x = exclusive(async () => { log.push('x+'); await sleep(40); log.push('x-'); return 7; });
    const y = exclusive(async () => { log.push('y+'); await sleep(10); log.push('y-'); });
    await sleep(5);
    const b = shared(async () => { log.push('b'); });
    assert.strictEqual(await x, 7);
    await Promise.all([a, y, b]);
    assert.deepStrictEqual(log.slice(0, 4), ['a+', 'a-', 'x+', 'x-']);
    assert.strictEqual(log.indexOf('y-') - log.indexOf('y+'), 1, 'nothing may run inside an exclusive block');

    // An error frees the window
    await assert.rejects(exclusive(async () => { throw new Error('boom'); }), /boom/);
    assert.strictEqual(await shared(async () => 'free'), 'free');

    // A hung call blocks neither side for ever
    const release = await enterShared();
    assert.strictEqual(await exclusive(async () => 'went on', { waitMs: 30 }), 'went on');
    release();
    release(); // harmless twice
    await assert.rejects(exclusive(() => new Promise(() => {}), { holdMs: 30 }), /window_timeout/);
    assert.strictEqual(await shared(async () => 'free'), 'free');

    // guard keeps everything else as it is
    const api = guard({ go: async (n) => n + 1, plain: () => 'sync' }, ['go']);
    assert.strictEqual(await api.go(1), 2);
    assert.strictEqual(api.plain(), 'sync');
    assert.throws(() => guard({}, ['missing']), /missing/);

    console.log('✅ UI lock tests passed!');
}

run().catch((err) => { console.error(err); process.exit(1); });

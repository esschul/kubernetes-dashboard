'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8').replace(/<script\b[^>]*><\/script>/g, '');
const loadScript = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8').replace(/^'use strict';/m, '');
const utilsSrc = loadScript('renderer-utils.js');
const prsSrc = loadScript('renderer-prs.js');

function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function setup(prs) {
    const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'http://localhost/' });
    const { window } = dom;
    const calls = { merge: [], approve: [], close: [] };
    const pending = new Map();
    const running = new Map();
    let maxPerRepo = 0;
    let maxTotal = 0;
    const toasts = [];
    const call = (kind) => async ({ repoFullName, prNumber }) => {
        calls[kind].push(`${repoFullName}#${prNumber}`);
        running.set(repoFullName, (running.get(repoFullName) || 0) + 1);
        maxPerRepo = Math.max(maxPerRepo, running.get(repoFullName));
        maxTotal = Math.max(maxTotal, [...running.values()].reduce((a, b) => a + b, 0));
        const d = deferred();
        pending.set(`${kind}:${repoFullName}#${prNumber}`, d);
        const res = await d.promise;
        running.set(repoFullName, running.get(repoFullName) - 1);
        return res;
    };
    window.kubeDashboard = {
        mergePr: call('merge'),
        approvePr: call('approve'),
        closePr: call('close'),
        clearPrCache: () => {},
    };
    window.showToast = (message, type) => toasts.push({ message, type });
    window.console.error = () => {};
    window.eval(utilsSrc);
    window.eval(prsSrc);
    window.eval("activePrTab = 'dependabot'; refreshPullRequests = () => {};");

    const doc = window.document;
    const list = doc.getElementById('prList');
    for (const pr of prs) {
        const cb = doc.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'pr-select-cb';
        cb.dataset.prKey = `${pr.repo}/${pr.number}`;
        cb.dataset.prRepo = pr.repo;
        cb.dataset.prNumber = String(pr.number);
        cb.dataset.prApproved = pr.approved ? '1' : '';
        list.appendChild(cb);
    }
    window.eval('updateBulkBar()');

    const select = (...keys) => {
        for (const cb of list.querySelectorAll('.pr-select-cb')) {
            if (keys.includes(cb.dataset.prKey)) {
                cb.checked = true;
                cb.dispatchEvent(new window.Event('change', { bubbles: true }));
            }
        }
    };
    const resolve = async (kind, id, res = { ok: true }) => {
        await tick();
        const d = pending.get(`${kind}:${id}`);
        assert.ok(d, `no pending ${kind} for ${id}`);
        pending.delete(`${kind}:${id}`);
        d.resolve(res);
        await tick();
    };
    const button = (id) => doc.getElementById(id);
    const checked = () => [...list.querySelectorAll('.pr-select-cb')].filter((cb) => cb.checked).map((cb) => cb.dataset.prKey);
    return { window, calls, select, resolve, button, checked, toasts, stats: () => ({ maxPerRepo, maxTotal }) };
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

console.log('\nbulk actions — real renderer-prs.js');

test('merges one PR at a time per repo, repos in parallel', async () => {
    const t = setup([
        { repo: 'bring/a', number: 1, approved: true },
        { repo: 'bring/a', number: 2, approved: true },
        { repo: 'bring/b', number: 3, approved: true },
    ]);
    t.select('bring/a/1', 'bring/a/2', 'bring/b/3');
    t.button('prBulkMerge').click();
    await tick();
    assert.deepEqual(t.calls.merge, ['bring/a#1', 'bring/b#3']);
    await t.resolve('merge', 'bring/a#1');
    assert.deepEqual(t.calls.merge, ['bring/a#1', 'bring/b#3', 'bring/a#2']);
    await t.resolve('merge', 'bring/b#3');
    await t.resolve('merge', 'bring/a#2');
    assert.deepEqual(t.stats(), { maxPerRepo: 1, maxTotal: 2 });
    assert.deepEqual(t.checked(), []);
});

test('shows status per PR and progress on the button while merging', async () => {
    const t = setup([
        { repo: 'bring/a', number: 1, approved: true },
        { repo: 'bring/a', number: 2, approved: true },
        { repo: 'bring/b', number: 3, approved: true },
    ]);
    for (const cb of t.window.document.querySelectorAll('.pr-select-cb')) {
        const card = t.window.document.createElement('div');
        card.className = 'pr-card';
        card.innerHTML = '<div class="deployment-pill-row"></div>';
        cb.replaceWith(card);
        card.prepend(cb);
    }
    const pill = (key) => {
        const cb = [...t.window.document.querySelectorAll('.pr-select-cb')].find((c) => c.dataset.prKey === key);
        const el = cb.closest('.pr-card').querySelector('.bulk-status-pill');
        return el ? el.textContent : null;
    };
    t.select('bring/a/1', 'bring/a/2', 'bring/b/3');
    t.button('prBulkMerge').click();
    await tick();
    assert.deepEqual(['bring/a/1', 'bring/a/2', 'bring/b/3'].map(pill), ['Merging…', 'Waiting', 'Merging…']);
    assert.equal(t.button('prBulkMerge').textContent, 'Merging 0 of 3…');
    await t.resolve('merge', 'bring/a#1');
    assert.deepEqual(['bring/a/1', 'bring/a/2', 'bring/b/3'].map(pill), ['Merged ✓', 'Merging…', 'Merging…']);
    assert.equal(t.button('prBulkMerge').textContent, 'Merging 1 of 3…');
    await t.resolve('merge', 'bring/b#3');
    await t.resolve('merge', 'bring/a#2', { ok: false, error: 'Pull request is not mergeable' });
    assert.deepEqual(['bring/a/1', 'bring/a/2', 'bring/b/3'].map(pill), [null, 'Failed', null]);
    assert.equal(t.button('prBulkMerge').textContent, 'Merge approved (1)');
});

test('only merges approved PRs', async () => {
    const t = setup([
        { repo: 'bring/a', number: 1, approved: true },
        { repo: 'bring/a', number: 2, approved: false },
    ]);
    t.select('bring/a/1', 'bring/a/2');
    t.button('prBulkMerge').click();
    await t.resolve('merge', 'bring/a#1');
    assert.deepEqual(t.calls.merge, ['bring/a#1']);
});

test('keeps going after a failed merge, keeps the failed PR selected and shows an error', async () => {
    const t = setup([
        { repo: 'bring/a', number: 1, approved: true },
        { repo: 'bring/a', number: 2, approved: true },
    ]);
    t.select('bring/a/1', 'bring/a/2');
    t.button('prBulkMerge').click();
    await t.resolve('merge', 'bring/a#1', { ok: false, error: 'Pull request is not mergeable' });
    await t.resolve('merge', 'bring/a#2');
    assert.deepEqual(t.checked(), ['bring/a/1']);
    assert.equal(t.toasts.length, 1);
    assert.equal(t.toasts[0].type, 'error');
    assert.match(t.toasts[0].message, /1 of 2 failed \(bring\/a#1: Pull request is not mergeable\)/);
});

test('locks all bulk buttons while running, also when the list refreshes mid-run', async () => {
    const t = setup([{ repo: 'bring/a', number: 1, approved: true }]);
    t.select('bring/a/1');
    t.button('prBulkMerge').click();
    await tick();
    t.window.eval('updateBulkBar()');
    for (const id of ['prBulkApprove', 'prBulkClose', 'prBulkMerge']) {
        assert.ok(t.button(id).disabled, `${id} should be disabled`);
    }
    assert.equal(t.button('prBulkMerge').textContent, 'Merging 0 of 1…');
    t.button('prBulkMerge').disabled = false;
    t.button('prBulkMerge').click();
    await tick();
    assert.deepEqual(t.calls.merge, ['bring/a#1']);
    await t.resolve('merge', 'bring/a#1');
    assert.equal(t.button('prBulkMerge').textContent, 'Merge approved');
});

test('approve keeps the selection so approved PRs can be merged right after', async () => {
    const t = setup([
        { repo: 'bring/a', number: 1 },
        { repo: 'bring/a', number: 2 },
    ]);
    t.select('bring/a/1', 'bring/a/2');
    t.button('prBulkApprove').click();
    await tick();
    assert.deepEqual(t.calls.approve, ['bring/a#1', 'bring/a#2']);
    await t.resolve('approve', 'bring/a#1');
    await t.resolve('approve', 'bring/a#2');
    assert.deepEqual(t.checked(), ['bring/a/1', 'bring/a/2']);
    assert.ok(!t.button('prBulkMerge').disabled);
});

test('merge stays disabled when no selected PR is approved', () => {
    const t = setup([{ repo: 'bring/a', number: 1 }]);
    t.select('bring/a/1');
    assert.ok(t.button('prBulkMerge').disabled);
    assert.ok(!t.button('prBulkApprove').disabled);
});

test('error message drops the gh command line', async () => {
    const t = setup([{ repo: 'bring/a', number: 1, approved: true }]);
    t.select('bring/a/1');
    t.button('prBulkMerge').click();
    await t.resolve('merge', 'bring/a#1', { ok: false, error: 'Command failed: /opt/homebrew/bin/gh pr merge 1 --squash --repo bring/a --admin\nGraphQL: Pull request is in clean status (mergePullRequest)\n' });
    assert.match(t.toasts[0].message, /bring\/a#1: GraphQL: Pull request is in clean status \(mergePullRequest\)\)$/);
});

test('approved PRs can be merged right after a bulk approve', async () => {
    const t = setup([{ repo: 'bring/a', number: 1 }]);
    t.select('bring/a/1');
    t.button('prBulkApprove').click();
    await t.resolve('approve', 'bring/a#1');
    assert.ok(!t.button('prBulkMerge').disabled);
    assert.equal(t.button('prBulkMerge').textContent, 'Merge approved (1)');
});

test('a failed close keeps the PR selected', async () => {
    const t = setup([{ repo: 'bring/a', number: 1 }]);
    t.select('bring/a/1');
    t.button('prBulkClose').click();
    await t.resolve('close', 'bring/a#1', { ok: false, error: 'HTTP 403' });
    assert.deepEqual(t.checked(), ['bring/a/1']);
    assert.match(t.toasts[0].message, /HTTP 403/);
});

(async () => {
    for (const { name, fn } of tests) {
        try {
            await fn();
            console.log(`  ✓ ${name}`);
        } catch (err) {
            console.error(`  ✗ ${name}`);
            console.error(`    ${err.message}`);
            process.exitCode = 1;
        }
    }
})();

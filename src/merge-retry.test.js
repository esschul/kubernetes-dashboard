'use strict';

const assert = require('node:assert/strict');
const { isTransientMergeError, retryTransientMergeErrors } = require('./merge-retry');

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function section(title) { tests.push({ title }); }

function failing(messages) {
    let calls = 0;
    const run = async () => {
        const message = messages[calls++];
        if (message === undefined) { return 'merged'; }
        throw Object.assign(new Error('Command failed: gh pr merge'), { stderr: message });
    };
    return { run, calls: () => calls };
}

section('isTransientMergeError');

test('treats base-branch-modified as transient', () => {
    assert.ok(isTransientMergeError({ stderr: 'GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)' }));
});
test('treats not-mergeable as transient', () => {
    assert.ok(isTransientMergeError({ message: 'Pull request is not mergeable' }));
});
test('does not retry real merge conflicts', () => {
    assert.ok(!isTransientMergeError({ stderr: 'Pull request bring/a#1 is not mergeable: the merge commit cannot be cleanly created.' }));
});
test('does not retry auth or missing-PR errors', () => {
    assert.ok(!isTransientMergeError({ stderr: 'HTTP 401: Bad credentials' }));
    assert.ok(!isTransientMergeError({ stderr: 'GraphQL: Could not resolve to a PullRequest with the number of 9999.' }));
    assert.ok(!isTransientMergeError(undefined));
});

section('retryTransientMergeErrors');

test('returns at once when the first attempt succeeds', async () => {
    const { run, calls } = failing([]);
    const sleeps = [];
    assert.equal(await retryTransientMergeErrors(run, { sleep: async (ms) => sleeps.push(ms) }), 'merged');
    assert.equal(calls(), 1);
    assert.deepEqual(sleeps, []);
});
test('retries transient errors with growing delay until it succeeds', async () => {
    const { run, calls } = failing(['Base branch was modified', 'Pull request is not mergeable']);
    const sleeps = [];
    assert.equal(await retryTransientMergeErrors(run, { delayMs: 100, sleep: async (ms) => sleeps.push(ms) }), 'merged');
    assert.equal(calls(), 3);
    assert.deepEqual(sleeps, [100, 200]);
});
test('gives up after the last attempt and throws the last error', async () => {
    const { run, calls } = failing(['Base branch was modified', 'Base branch was modified', 'Base branch was modified', 'Base branch was modified']);
    await assert.rejects(retryTransientMergeErrors(run, { attempts: 4, sleep: async () => {} }), /Command failed/);
    assert.equal(calls(), 4);
});
test('does not retry other errors', async () => {
    const { run, calls } = failing(['HTTP 401: Bad credentials']);
    await assert.rejects(retryTransientMergeErrors(run, { sleep: async () => {} }));
    assert.equal(calls(), 1);
});

(async () => {
    for (const { title, name, fn } of tests) {
        if (title) { console.log(`\n${title}`); continue; }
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

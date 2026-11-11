'use strict';

const assert = require('node:assert/strict');
const {
    escapeHtml,
    getStatusLabel,
    getImageTag,
    formatRelativeTime,
    getAgePillClass,
    formatDuration,
    isFailingStatus,
    getPipelineBranchType,
    getPipelineStatusClass,
    getPipelineStatusLabel,
    parseLogLine,
    logLineMatchesFilter,
    isDependabotPr,
    getLocalDateKey,
    getTrelloCardFromBranch,
    groupTrelloCards,
    runSequentialPerGroup,
} = require('./renderer-utils');

function test(name, fn) {
    try {
        fn();
        console.log(`  ✓ ${name}`);
    } catch (err) {
        console.error(`  ✗ ${name}`);
        console.error(`    ${err.message}`);
        process.exitCode = 1;
    }
}

// ── escapeHtml ────────────────────────────────────────────────────────────────
console.log('\nescapeHtml');

test('escapes & < > "', () => {
    assert.equal(escapeHtml('<b class="x">&</b>'), '&lt;b class=&quot;x&quot;&gt;&amp;&lt;/b&gt;');
});
test('returns empty string for falsy input', () => {
    assert.equal(escapeHtml(''), '');
    assert.equal(escapeHtml(null), '');
    assert.equal(escapeHtml(undefined), '');
});
test('passes through plain text unchanged', () => {
    assert.equal(escapeHtml('hello world'), 'hello world');
});

// ── getStatusLabel ────────────────────────────────────────────────────────────
console.log('\ngetStatusLabel');

test('returns known label for crash-loop', () => {
    assert.equal(getStatusLabel('crash-loop'), 'CrashLoopBackOff');
});
test('returns known label for scaled-down', () => {
    assert.equal(getStatusLabel('scaled-down'), 'Scaled down');
});
test('returns status itself for unknown values', () => {
    assert.equal(getStatusLabel('unknown-status'), 'unknown-status');
});

// ── getImageTag ───────────────────────────────────────────────────────────────
console.log('\ngetImageTag');

test('returns null for missing image', () => {
    assert.equal(getImageTag(null), null);
    assert.equal(getImageTag(''), null);
});
test('truncates long hex hash to 8 chars', () => {
    assert.equal(getImageTag('registry/app:abcdef1234567890'), 'abcdef12');
});
test('returns plain tag unchanged', () => {
    assert.equal(getImageTag('registry/app:v1.2.3'), 'v1.2.3');
});
test('returns null for image with no colon', () => {
    assert.equal(getImageTag('registryapp'), null);
});

// ── formatRelativeTime ────────────────────────────────────────────────────────
console.log('\nformatRelativeTime');

test('returns "just now" for < 1 minute ago', () => {
    const ts = new Date(Date.now() - 30_000).toISOString();
    assert.equal(formatRelativeTime(ts), 'just now');
});
test('returns minutes ago for < 1 hour', () => {
    const ts = new Date(Date.now() - 15 * 60_000).toISOString();
    assert.equal(formatRelativeTime(ts), '15m ago');
});
test('returns hours ago for < 24 hours', () => {
    const ts = new Date(Date.now() - 3 * 3_600_000).toISOString();
    assert.equal(formatRelativeTime(ts), '3h ago');
});
test('returns days ago for >= 24 hours', () => {
    const ts = new Date(Date.now() - 2 * 24 * 3_600_000).toISOString();
    assert.equal(formatRelativeTime(ts), '2d ago');
});

// ── getAgePillClass ───────────────────────────────────────────────────────────
console.log('\ngetAgePillClass');

test('returns is-none for missing value', () => {
    assert.equal(getAgePillClass(null), 'age-pill is-none');
    assert.equal(getAgePillClass(''), 'age-pill is-none');
});
test('returns is-fresh for < 1 hour', () => {
    const ts = new Date(Date.now() - 30 * 60_000).toISOString();
    assert.equal(getAgePillClass(ts), 'age-pill is-fresh');
});
test('returns is-notice for 1-24 hours', () => {
    const ts = new Date(Date.now() - 12 * 3_600_000).toISOString();
    assert.equal(getAgePillClass(ts), 'age-pill is-notice');
});
test('returns is-warning for 24-72 hours', () => {
    const ts = new Date(Date.now() - 48 * 3_600_000).toISOString();
    assert.equal(getAgePillClass(ts), 'age-pill is-warning');
});
test('returns is-critical for > 72 hours', () => {
    const ts = new Date(Date.now() - 96 * 3_600_000).toISOString();
    assert.equal(getAgePillClass(ts), 'age-pill is-critical');
});

// ── formatDuration ────────────────────────────────────────────────────────────
console.log('\nformatDuration');

test('formats seconds only', () => {
    assert.equal(formatDuration(45_000), '45s');
});
test('formats minutes and seconds', () => {
    assert.equal(formatDuration(125_000), '2m 5s');
});
test('formats zero', () => {
    assert.equal(formatDuration(0), '0s');
});

// ── isFailingStatus ───────────────────────────────────────────────────────────
console.log('\nisFailingStatus');

test('returns true for failing statuses', () => {
    assert.equal(isFailingStatus('error'), true);
    assert.equal(isFailingStatus('crash-loop'), true);
    assert.equal(isFailingStatus('failed'), true);
    assert.equal(isFailingStatus('unavailable'), true);
});
test('returns false for non-failing statuses', () => {
    assert.equal(isFailingStatus('healthy'), false);
    assert.equal(isFailingStatus('progressing'), false);
    assert.equal(isFailingStatus('scaled-down'), false);
});

// ── getPipelineBranchType ─────────────────────────────────────────────────────
console.log('\ngetPipelineBranchType');

test('returns branch for PR branches', () => {
    assert.equal(getPipelineBranchType({ sourceBranch: 'PR #42' }), 'branch');
});
test('returns master for main branch', () => {
    assert.equal(getPipelineBranchType({ sourceBranch: 'main' }), 'master');
    assert.equal(getPipelineBranchType({ sourceBranch: 'master' }), 'master');
});
test('returns branch for feature branch with Batched CI trigger', () => {
    assert.equal(getPipelineBranchType({ sourceBranch: 'feature/foo', trigger: 'Batched CI' }), 'branch');
});
test('returns master for main branch with Batched CI trigger', () => {
    assert.equal(getPipelineBranchType({ sourceBranch: 'main', trigger: 'Batched CI' }), 'master');
});
test('returns branch for named feature branch', () => {
    assert.equal(getPipelineBranchType({ sourceBranch: 'feature/my-feature' }), 'branch');
});

// ── getPipelineStatusClass ────────────────────────────────────────────────────
console.log('\ngetPipelineStatusClass');

test('returns is-progressing for inProgress', () => {
    assert.equal(getPipelineStatusClass({ status: 'inProgress' }), 'is-progressing');
});
test('returns is-healthy for succeeded', () => {
    assert.equal(getPipelineStatusClass({ status: 'completed', result: 'succeeded' }), 'is-healthy');
});
test('returns is-failed for failed', () => {
    assert.equal(getPipelineStatusClass({ status: 'completed', result: 'failed' }), 'is-failed');
});
test('returns is-scaled-down for canceled', () => {
    assert.equal(getPipelineStatusClass({ status: 'completed', result: 'canceled' }), 'is-scaled-down');
});

// ── getPipelineStatusLabel ────────────────────────────────────────────────────
console.log('\ngetPipelineStatusLabel');

test('returns Running for inProgress', () => {
    assert.equal(getPipelineStatusLabel({ status: 'inProgress' }), 'Running');
});
test('returns Queued for notStarted', () => {
    assert.equal(getPipelineStatusLabel({ status: 'notStarted' }), 'Queued');
});
test('returns Succeeded for succeeded result', () => {
    assert.equal(getPipelineStatusLabel({ status: 'completed', result: 'succeeded' }), 'Succeeded');
});
test('returns Partial for partiallySucceeded', () => {
    assert.equal(getPipelineStatusLabel({ status: 'completed', result: 'partiallySucceeded' }), 'Partial');
});

// ── parseLogLine ──────────────────────────────────────────────────────────────
console.log('\nparseLogLine');

function expectedLocalTime(iso) {
    return new Date(iso).toLocaleTimeString('no', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

test('parses ISO timestamp and message', () => {
    const iso = '2026-06-25T12:34:56.789012345Z';
    const { ts, msg } = parseLogLine(`${iso} hello world`);
    assert.equal(ts, expectedLocalTime(iso));
    assert.equal(msg, 'hello world');
});
test('returns empty ts for lines without timestamp', () => {
    const { ts, msg } = parseLogLine('plain log line');
    assert.equal(ts, '');
    assert.equal(msg, 'plain log line');
});
test('handles message with spaces and special chars', () => {
    const iso = '2026-06-25T08:00:00.000000000Z';
    const { ts, msg } = parseLogLine(`${iso} GET /api/status 200 OK`);
    assert.equal(ts, expectedLocalTime(iso));
    assert.equal(msg, 'GET /api/status 200 OK');
});
test('parses timestamp and retains pod prefix from all-pods stream', () => {
    const iso = '2026-06-25T12:34:56.789012345Z';
    const { ts, msg } = parseLogLine(`[my-pod-abc123] ${iso} request received`);
    assert.equal(ts, expectedLocalTime(iso));
    assert.equal(msg, '[my-pod-abc123] request received');
});
test('returns full raw line when prefixed line has no timestamp', () => {
    const { ts, msg } = parseLogLine('[my-pod-abc123] plain log line');
    assert.equal(ts, '');
    assert.equal(msg, '[my-pod-abc123] plain log line');
});

// ── logLineMatchesFilter ─────────────────────────────────────────────────────
console.log('\nlogLineMatchesFilter');

test('empty filter matches every log line', () => {
    assert.equal(logLineMatchesFilter('plain log line', ''), true);
    assert.equal(logLineMatchesFilter('plain log line', '   '), true);
});
test('matches log lines case-insensitively', () => {
    assert.equal(logLineMatchesFilter('GET /api/orders 500 ERROR', 'error'), true);
    assert.equal(logLineMatchesFilter('GET /api/orders 500 ERROR', 'orders'), true);
});
test('hides log lines that do not match the filter', () => {
    assert.equal(logLineMatchesFilter('GET /api/orders 200 OK', 'error'), false);
});
test('matches visible message text after timestamp parsing', () => {
    assert.equal(logLineMatchesFilter('2026-06-25T12:34:56.789012345Z payment failed', 'payment'), true);
});
test('matches all-pods prefix text after timestamp parsing', () => {
    assert.equal(logLineMatchesFilter('[my-pod-abc123] 2026-06-25T12:34:56.789012345Z request received', 'my-pod'), true);
    assert.equal(logLineMatchesFilter('[my-pod-abc123] 2026-06-25T12:34:56.789012345Z request received', 'request'), true);
});

// ── isDependabotPr ────────────────────────────────────────────────────────────
console.log('\nisDependabotPr');

test('returns true for app/dependabot (REST login)', () => {
    assert.equal(isDependabotPr({ author: { login: 'app/dependabot' } }), true);
});
test('returns true for dependabot[bot] (REST login)', () => {
    assert.equal(isDependabotPr({ author: { login: 'dependabot[bot]' } }), true);
});
test('returns true for dependabot (GraphQL login)', () => {
    assert.equal(isDependabotPr({ author: { login: 'dependabot' } }), true);
});
test('returns false for a human author', () => {
    assert.equal(isDependabotPr({ author: { login: 'octocat' } }), false);
});
test('returns false when author is missing', () => {
    assert.equal(isDependabotPr({}), false);
    assert.equal(isDependabotPr({ author: null }), false);
});

// ── getLocalDateKey ───────────────────────────────────────────────────────────
console.log('\ngetLocalDateKey');

test('formats an ISO date string as YYYY-MM-DD', () => {
    assert.equal(getLocalDateKey('2026-09-03T12:00:00Z'), new Date('2026-09-03T12:00:00Z').toLocaleDateString('sv').replace(/\//g, '-').slice(0, 10) || getLocalDateKey('2026-09-03T12:00:00Z'));
    // verify format shape
    assert.match(getLocalDateKey('2026-09-03T12:00:00Z'), /^\d{4}-\d{2}-\d{2}$/);
});
test('returns todays date when no argument given', () => {
    const today = getLocalDateKey();
    assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(today, getLocalDateKey(new Date().toISOString()));
});
test('pads single-digit month and day', () => {
    assert.match(getLocalDateKey('2026-01-05T00:00:00Z'), /^\d{4}-\d{2}-\d{2}$/);
});

// ── getTrelloCardFromBranch ───────────────────────────────────────────────────
console.log('\ngetTrelloCardFromBranch');

test('reads the card shortLink from a b branch name', () => {
    assert.deepEqual(getTrelloCardFromBranch('add-booking-validation-for-3639_xRqkAzIU'), {
        id: 'xRqkAzIU',
        slug: 'add-booking-validation-for-3639',
        url: 'https://trello.com/c/xRqkAzIU',
    });
});
test('returns null for branches without a card suffix', () => {
    assert.equal(getTrelloCardFromBranch('feat/retry-logic'), null);
    assert.equal(getTrelloCardFromBranch('dependabot/npm_and_yarn/electron-38.1.0'), null);
    assert.equal(getTrelloCardFromBranch('fix_short'), null);
});
test('returns null when branch is missing', () => {
    assert.equal(getTrelloCardFromBranch(undefined), null);
    assert.equal(getTrelloCardFromBranch(''), null);
});

// ── groupTrelloCards ──────────────────────────────────────────────────────────
console.log('\ngroupTrelloCards');

const board = {
    lists: [{ id: 'backlog', name: 'Backlog' }, { id: 'dev', name: 'In development' }, { id: 'review', name: 'In review' }],
    cards: [
        { id: 'c1', idList: 'dev', name: 'Explore return options', shortUrl: 'https://trello.com/c/AbCd1234' },
        { id: 'c2', idList: 'review', name: 'New credentials', shortUrl: 'https://trello.com/c/EfGh5678' },
        { id: 'c3', idList: 'dev', name: 'No PRs yet', shortUrl: 'https://trello.com/c/IjKl9012' },
    ],
};

test('puts the last board list first and keeps board order of cards', () => {
    const sections = groupTrelloCards(board, {});
    assert.deepEqual(sections.map((s) => s.list.id), ['review', 'dev', 'backlog']);
    assert.deepEqual(sections[1].groups.map((g) => g.card.id), ['c1', 'c3']);
});
test('matches open and merged PRs to cards by branch shortLink', () => {
    const sections = groupTrelloCards(board, {
        open: [
            { url: 'u1', headRefName: 'returns_AbCd1234', updatedAt: '2026-10-29T10:00:00Z' },
            { url: 'u2', headRefName: 'returns-woo_AbCd1234', updatedAt: '2026-10-30T10:00:00Z' },
            { url: 'u3', headRefName: 'feat/other' },
        ],
        merged: [{ url: 'u4', headRefName: 'returns-api_AbCd1234', mergedAt: '2026-10-29T08:00:00Z' }],
    });
    const group = sections[1].groups[0];
    assert.deepEqual(group.open.map((p) => p.url), ['u2', 'u1']);
    assert.deepEqual(group.merged.map((p) => p.url), ['u4']);
    assert.deepEqual(sections[1].groups[1].open, []);
});
test('uses card comment links: known PRs become full rows, the rest stay links', () => {
    const comments = { c2: [{ url: 'u9', label: 'pickup-point #2047' }, { url: 'old', label: 'iac #1', status: { cls: 'merged' } }] };
    const sections = groupTrelloCards(board, { open: [{ url: 'u9', headRefName: 'creds' }] }, { commentLinks: (card) => comments[card.id] || [] });
    const group = sections[0].groups[0];
    assert.deepEqual(group.open.map((p) => p.url), ['u9']);
    assert.deepEqual(group.linked.map((l) => l.url), ['old']);
});
test('skips hidden lists', () => {
    const sections = groupTrelloCards(board, {}, { hiddenListIds: new Set(['backlog']) });
    assert.deepEqual(sections.map((s) => s.list.id), ['review', 'dev']);
});

// ── runSequentialPerGroup ─────────────────────────────────────────────────────
console.log('\nrunSequentialPerGroup');

(async () => {
    const running = new Map();
    let maxPerRepo = 0;
    let maxTotal = 0;
    const items = [{ repo: 'a', n: 1 }, { repo: 'a', n: 2 }, { repo: 'b', n: 3 }, { repo: 'a', n: 4 }, { repo: 'b', n: 5 }];
    const results = await runSequentialPerGroup(items, (i) => i.repo, async (item) => {
        running.set(item.repo, (running.get(item.repo) || 0) + 1);
        maxPerRepo = Math.max(maxPerRepo, running.get(item.repo));
        maxTotal = Math.max(maxTotal, [...running.values()].reduce((x, y) => x + y, 0));
        await new Promise((r) => setTimeout(r, 5));
        running.set(item.repo, running.get(item.repo) - 1);
        if (item.n === 2) { throw new Error('conflict'); }
        return item.n;
    });
    test('runs at most one item per group at a time', () => assert.equal(maxPerRepo, 1));
    test('runs different groups in parallel', () => assert.equal(maxTotal, 2));
    test('keeps going after a failure and returns results in input order', () => {
        assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
        assert.deepEqual(results.filter((r) => r.value).map((r) => r.value), [1, 3, 4, 5]);
        assert.equal(results[1].reason.message, 'conflict');
    });
})();

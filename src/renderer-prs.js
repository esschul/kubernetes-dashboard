'use strict';
/* exported latestPrData, prRefreshInProgress, isDependabotPr, fetchAvatar, refreshPullRequests, renderPrView, fillPrAvatars, renderCardGroupHeader, renderPrCard, showPrCommentsModal */

let prRefreshInProgress = false;
let qaDeploymentsByBranch = new Map(); // branch → deployment object
let testDeploymentsByBranch = new Map(); // branch → deployment object
let dependabotInactiveWarning = false;
let activePrTab = 'open';
let activePrFilter = 'all';
let activeMergedSub = 'today';
let mergedSearchPrs = null;
let mergedSearchFetching = false;
let latestPrData = null;
let prGroupBy = null;
let selectedPrKeys = new Set();
let bulkActionRunning = null;
let bulkProgress = { done: 0, total: 0 };
const bulkStatusByKey = new Map();
const BULK_STATUS = {
    approve: { queued: 'Queued', running: 'Approving…', done: 'Approved ✓', doneClass: 'is-approved', verb: 'Approving' },
    close: { queued: 'Queued', running: 'Closing…', done: 'Closed ✓', doneClass: 'is-draft', verb: 'Closing' },
    merge: { queued: 'Waiting', running: 'Merging…', done: 'Merged ✓', doneClass: 'is-merged', verb: 'Merging' },
};
const MERGED_LINGER_MS = 4000;
const justMergedPrKeys = new Set();
const seenPrKeys = new Set();
const approvedPrKeys = new Set();
const avatarCache = new Map();

function patchPrApproved(repoFullName, prNumber) {
    if (!latestPrData) { return; }
    const url = `https://github.com/${repoFullName}/pull/${prNumber}`;
    for (const list of [latestPrData.pullRequests, latestPrData.dependabotPullRequests, latestPrData.iacPullRequests]) {
        const pr = (list || []).find((p) => p.url === url);
        if (pr) { pr.reviewDecision = 'APPROVED'; }
    }
    renderPrView(latestPrData);
}

function patchPrMerged(repoFullName, prNumber) {
    if (!latestPrData) { return; }
    const url = `https://github.com/${repoFullName}/pull/${prNumber}`;
    const mergedAt = new Date().toISOString();
    // Remove from open lists, add to merged
    for (const key of ['pullRequests', 'dependabotPullRequests', 'iacPullRequests']) {
        if (!latestPrData[key]) { continue; }
        const idx = latestPrData[key].findIndex((p) => p.url === url);
        if (idx !== -1) {
            const [pr] = latestPrData[key].splice(idx, 1);
            pr.mergedAt = mergedAt;
            latestPrData.mergedPullRequests = [pr, ...(latestPrData.mergedPullRequests || [])];
        }
    }
    renderPrView(latestPrData);
    updatePrNavCount(latestPrData);
}

// isDependabotPr and getLocalDateKey are defined in renderer-utils.js

const BOT_AVATAR_SVG = `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" class="pr-avatar-bot-icon"><rect x="3" y="8" width="18" height="13" rx="3" stroke="currentColor" stroke-width="1.5"/><path d="M9 8V6a3 3 0 0 1 6 0v2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="9" cy="14" r="1.5" fill="currentColor"/><circle cx="15" cy="14" r="1.5" fill="currentColor"/><path d="M8 18h8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><path d="M12 3v2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;

const MANIFEST_FILES = [
    // npm
    { manifest: 'package.json', locks: ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'] },
    // Python
    { manifest: 'requirements.txt', locks: ['poetry.lock', 'Pipfile.lock'] },
    { manifest: 'pyproject.toml', locks: ['poetry.lock', 'Pipfile.lock'] },
    { manifest: 'Pipfile', locks: ['Pipfile.lock'] },
    // PHP
    { manifest: 'composer.json', locks: ['composer.lock'] },
    // Gradle — only flag if project has already opted into lock files
    { manifest: 'gradle.lockfile', locks: ['gradle.lockfile'] },
];

function analyzeDependabotPr(pr) {
    const warnings = [];
    const title = pr.title || '';
    const files = (pr.files || []).map((f) => (typeof f === 'string' ? f : f.path || f.filename || ''));

    // Detect major version bump from title: "Bump X from A to B"
    const bumpMatch = title.match(/bump .+ from (\d+)\.\S+ to (\d+)\./i);
    if (bumpMatch) {
        const fromMajor = parseInt(bumpMatch[1], 10);
        const toMajor = parseInt(bumpMatch[2], 10);
        if (toMajor > fromMajor) { warnings.push({ type: 'major', label: 'Major bump', level: 'danger' }); }
    }

    // Detect new dependency (no "from X to Y" in title)
    const isUpdate = /\bfrom\s+\S+\s+to\s+/i.test(title);
    if (!isUpdate && /\badd\b|\bnew\b/i.test(title)) {
        warnings.push({ type: 'new-dep', label: 'New dep', level: 'warning' });
    }

    // Detect missing lock file
    for (const { manifest, locks } of MANIFEST_FILES) {
        const hasManifest = files.some((f) => f === manifest || f.endsWith(`/${manifest}`));
        if (hasManifest) {
            const hasLock = locks.some((lock) => files.some((f) => f === lock || f.endsWith(`/${lock}`)));
            if (!hasLock) {
                warnings.push({ type: 'no-lock', label: 'No lock file', level: 'warning' });
                break;
            }
        }
    }

    return warnings;
}


async function fetchAvatar(login) {
    if (avatarCache.has(login)) { return avatarCache.get(login); }
    // Use GitHub's public avatar URL — no API call needed, no rate limit
    const url = `https://github.com/${encodeURIComponent(login)}.png?size=64`;
    avatarCache.set(login, url);
    return url;
}

function notifyNewPrs(pullRequests) {
    const config = loadConfig();
    if (!config.notificationsEnabled) { return; }
    const isFirstFetch = seenPrKeys.size === 0;
    for (const pr of pullRequests) {
        if (isDependabotPr(pr)) { continue; }
        const key = `${pr.repository}/${pr.number}`;
        if (!seenPrKeys.has(key)) {
            seenPrKeys.add(key);
            if (!isFirstFetch) {
                new Notification(`New PR: ${pr.repository}`, {
                    body: `#${pr.number} ${pr.title}`,
                    silent: false,
                });
            }
        }
    }
}

// Persistent smoketests listener — lives for the lifetime of the page, independent of fetch lifecycle
window.kubeDashboard.onPrPartial?.((partial) => {
    if (partial.type !== 'smoketests' || !partial.repository) { return; }
    if (!latestPrData?.dependabotPullRequests) { return; }
    let changed = false;
    for (const pr of latestPrData.dependabotPullRequests) {
        if (pr.repository === partial.repository && !pr.hasSmoketests) { pr.hasSmoketests = true; changed = true; }
    }
    if (changed && activePrTab === 'dependabot') { renderPrView(latestPrData); }
});

document.getElementById('prTabSwitcher').addEventListener('click', (e) => {
    const btn = e.target.closest('.env-btn[data-pr-tab]');
    if (!btn) { return; }
    activePrTab = btn.dataset.prTab;
    document.querySelectorAll('.env-btn[data-pr-tab]').forEach((b) => {
        b.classList.toggle('is-active', b.dataset.prTab === activePrTab);
    });
    document.getElementById('mergedSubfilter').classList.toggle('hidden', activePrTab !== 'merged');
    document.getElementById('mergedSearchPanel').classList.toggle('hidden', activePrTab !== 'merged' || activeMergedSub !== 'search');
    activePrFilter = 'all';
    document.querySelectorAll('.filter-chip[data-pr-filter]').forEach((c) => {
        c.classList.toggle('is-active', c.dataset.prFilter === 'all');
    });
    clearSelection();
    const inactBanner = document.getElementById('dependabotInactivityWarning');
    if (inactBanner) {
        const show = dependabotInactiveWarning && activePrTab === 'dependabot' && !inactBanner.dataset.dismissed;
        inactBanner.classList.toggle('hidden', !show);
    }
    if (latestPrData) { renderPrView(latestPrData); }
});

document.getElementById('mergedSubfilter').addEventListener('click', (e) => {
    const btn = e.target.closest('.merged-sub-btn[data-merged-sub]');
    if (!btn) { return; }
    activeMergedSub = btn.dataset.mergedSub;
    document.querySelectorAll('.merged-sub-btn').forEach((b) => {
        b.classList.toggle('is-active', b.dataset.mergedSub === activeMergedSub);
    });
    document.getElementById('mergedSearchPanel').classList.toggle('hidden', activeMergedSub !== 'search');
    if (activeMergedSub !== 'search') { mergedSearchPrs = null; }
    if (activeMergedSub === 'search') {
        populateMergedSearchRepos();
        const fromEl = document.getElementById('mergedSearchFrom');
        if (!fromEl.value) {
            fromEl.value = getLocalDateKey(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000));
        }
    }
    if (latestPrData) { updatePrNavCount(latestPrData); renderPrView(latestPrData); }
});

async function populateMergedSearchRepos() {
    const config = loadConfig();
    const teams = (config.teams || []).filter((t) => t.namespace);
    if (!config.githubOrg || teams.length === 0) { return; }
    const select = document.getElementById('mergedSearchRepo');
    try {
        const results = await Promise.allSettled(
            teams.map((team) => window.kubeDashboard.fetchRepoList({ org: config.githubOrg, topic: team.githubTopic || team.namespace }))
        );
        const repos = [...new Set(results.filter((r) => r.status === 'fulfilled').flatMap((r) => r.value))].sort();
        select.innerHTML = '<option value="">All apps</option>';
        repos.forEach((nameWithOwner) => {
            const name = nameWithOwner.split('/').pop();
            const opt = document.createElement('option');
            opt.value = nameWithOwner;
            opt.textContent = name;
            select.appendChild(opt);
        });
    } catch (e) {
        console.error('[prs] fetchRepoList failed', e);
    }
}

async function runMergedSearch() {
    if (mergedSearchFetching) { return; }
    if (!validateMergedSearchDates()) { return; }
    const config = loadConfig();
    const teams = (config.teams || []).filter((t) => t.namespace);
    if (!config.githubOrg || teams.length === 0) { return; }
    const prTopic = teams[0].githubTopic || teams[0].namespace;
    const text = document.getElementById('mergedSearchText').value.trim();
    const author = document.getElementById('mergedSearchAuthor').value.trim();
    const from = document.getElementById('mergedSearchFrom').value || null;
    const to = document.getElementById('mergedSearchTo').value || null;
    const repo = document.getElementById('mergedSearchRepo').value || null;
    const limit = Math.max(1, Math.min(500, parseInt(document.getElementById('mergedSearchLimit').value, 10) || 50));
    mergedSearchFetching = true;
    mergedSearchPrs = null;
    document.getElementById('prStatusPanel').textContent = 'Searching…';
    if (latestPrData) { updatePrNavCount(latestPrData); renderPrView(latestPrData); }
    try {
        const result = await window.kubeDashboard.fetchMergedPrsForRange({
            org: config.githubOrg,
            topic: prTopic,
            watchedRepos: [],
            namespace: teams[0].namespace,
            from: from || getLocalDateKey(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)),
            to: to || undefined,
            text: text || undefined,
            author: author || undefined,
            repo: repo || undefined,
            limit,
        });
        mergedSearchPrs = result.mergedRangePullRequests || [];
        document.getElementById('prStatusPanel').textContent = '';
    } catch (e) {
        console.error('[prs] merged search failed', e);
        mergedSearchPrs = [];
        document.getElementById('prStatusPanel').textContent = `Search failed: ${e.message || e}`;
    } finally {
        mergedSearchFetching = false;
        if (document.getElementById('prStatusPanel').textContent === 'Searching…') {
            document.getElementById('prStatusPanel').textContent = '';
        }
    }
    if (latestPrData) { updatePrNavCount(latestPrData); renderPrView(latestPrData); }
}

function validateMergedSearchDates() {
    const fromEl = document.getElementById('mergedSearchFrom');
    const toEl = document.getElementById('mergedSearchTo');
    const from = fromEl.value;
    const to = toEl.value;
    if (from) { toEl.min = from; }
    if (to) { fromEl.max = to; }
    const invalid = from && to && from > to;
    fromEl.classList.toggle('is-invalid', !!invalid);
    toEl.classList.toggle('is-invalid', !!invalid);
    return !invalid;
}

document.getElementById('mergedSearchFrom').addEventListener('change', validateMergedSearchDates);
document.getElementById('mergedSearchTo').addEventListener('change', validateMergedSearchDates);
document.getElementById('mergedSearchGo').addEventListener('click', runMergedSearch);
document.getElementById('mergedSearchText').addEventListener('keydown', (e) => { if (e.key === 'Enter') { runMergedSearch(); } });
document.getElementById('mergedSearchAuthor').addEventListener('keydown', (e) => { if (e.key === 'Enter') { runMergedSearch(); } });

document.getElementById('prFilterBar').addEventListener('click', (e) => {
    if (e.target.closest('#prFilterExpand')) {
        document.getElementById('prFilterBar').classList.toggle('filter-bar-expanded');
        e.stopPropagation();
        return;
    }
    const chip = e.target.closest('.filter-chip[data-pr-filter]');
    if (!chip) { return; }
    activePrFilter = chip.dataset.prFilter;
    document.querySelectorAll('.filter-chip[data-pr-filter]').forEach((c) => {
        c.classList.toggle('is-active', c.dataset.prFilter === activePrFilter);
    });
    document.getElementById('prFilterBar').classList.remove('filter-bar-expanded');
    if (latestPrData) { renderPrView(latestPrData); }
});

function renderMarkdown(text) {
    if (!text) { return ''; }
    // Extract real <a> tags before escaping, replace with placeholders
    const links = [];
    const withoutLinks = text
        .replace(/<a\s[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, url, label) => {
            const i = links.length;
            links.push({ url, label: label.replace(/<[^>]+>/g, '') });
            return `\x00link${i}\x00`;
        })
        // strip remaining <a> tags (relative hrefs etc), keep their text
        .replace(/<a\s[^>]*>([\s\S]*?)<\/a>/gi, '$1')
        // strip <details>/<summary> tags, keep their text
        .replace(/<\/?details[^>]*>/gi, '')
        .replace(/<summary>([\s\S]*?)<\/summary>/gi, '\n**$1**\n');

    const escaped = withoutLinks
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

    return escaped
        // restore real HTML links
        .replace(/\x00link(\d+)\x00/g, (_, i) => {
            const { url, label } = links[Number(i)];
            return `<a href="${url}" class="pr-comment-link" data-url="${url}">${escapeHtml(label)}</a>`;
        })
        // markdown links [text](url)
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, (_, t, u) => `<a href="${u}" class="pr-comment-link" data-url="${u}">${t}</a>`)
        // bare URLs
        .replace(/(?<![="'(])(https?:\/\/[^\s<>"')\]]+)/g, (u) => `<a href="${u}" class="pr-comment-link" data-url="${u}">${u}</a>`)
        // headings ## / ###
        .replace(/^#{1,6} (.+)$/gm, '<strong>$1</strong>')
        // bold **text**
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        // inline code `code`
        .replace(/`([^`]+)`/g, '<code class="pr-comment-code">$1</code>')
        // markdown table separator rows (|----|) → skip
        .replace(/^\|[-| :]+\|$/gm, '')
        // markdown table rows → grid cells
        .replace(/^\|(.*)\|$/gm, (_, row) => {
            const cells = row.split('|').map((c) => c.trim());
            return `<span class="pr-comment-table-row">${cells.map((c) => `<span class="pr-comment-table-cell">${c}</span>`).join('')}</span>`;
        })
        // newlines
        .replace(/\n/g, '<br>')
        // remove <br> immediately before/after table rows
        .replace(/(<br>)+(<span class="pr-comment-table-row")/g, '$2')
        .replace(/(<\/span>)(<br>)+/g, '$1')
        // collapse multiple consecutive <br> into two max
        .replace(/(<br>){3,}/g, '<br><br>');
}

function renderCommentsList(comments) {
    if (comments.length === 0) { return '<p class="pr-comments-empty">No comments yet.</p>'; }
    return comments.map((c) => {
        const date = c.createdAt ? new Date(c.createdAt).toLocaleString('no', { dateStyle: 'short', timeStyle: 'short' }) : '';
        const author = c.author?.login || c.author?.name || 'unknown';
        const typeLabel = c.type === 'review' ? ' · review' : '';
        return `<div class="pr-comment">
            <div class="pr-comment-header"><span class="pr-comment-author">${escapeHtml(author)}${typeLabel}</span><span class="pr-comment-date">${escapeHtml(date)}</span></div>
            <div class="pr-comment-body">${renderMarkdown(c.body || '')}</div>
        </div>`;
    }).join('');
}

async function showPrCommentsModal(prKey) {
    const allPrs = [...(latestPrData?.pullRequests || []), ...(latestPrData?.dependabotPullRequests || []), ...(latestPrData?.iacPullRequests || [])];
    const pr = allPrs.find((p) => `${p.repository}/${p.number}` === prKey);
    if (!pr) { return; }

    const comments = [
        ...(pr.comments || []).map((c) => ({ ...c, type: 'comment' })),
        ...(pr.reviews || []).filter((r) => String(r.body || '').trim()).map((r) => ({ ...r, createdAt: r.submittedAt || r.createdAt, type: 'review' })),
    ].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

    let modal = document.getElementById('prCommentsModal');
    if (!modal) {
        modal = document.createElement('dialog');
        modal.id = 'prCommentsModal';
        modal.className = 'pr-comments-modal';
        modal.innerHTML = '<div class="pr-comments-inner"><button class="pr-comments-close" id="prCommentsClose">✕</button><h3 class="pr-comments-title" id="prCommentsTitle"></h3><div class="pr-comments-list" id="prCommentsList"></div></div>';
        document.body.appendChild(modal);
        modal.addEventListener('click', (e) => {
            const link = e.target.closest('.pr-comment-link[data-url]');
            if (link) { e.preventDefault(); window.kubeDashboard.openExternal(link.dataset.url); }
        });
        document.getElementById('prCommentsClose').addEventListener('click', () => modal.close());
    }

    document.getElementById('prCommentsTitle').textContent = `#${pr.number} ${pr.title} — ${comments.length} comment${comments.length !== 1 ? 's' : ''}`;
    const list = document.getElementById('prCommentsList');

    const commitPlaceholder = pr.headRefOid
        ? `<div class="pr-comment pr-comment--commit pr-comment--loading"><div class="pr-comment-header"><span class="pr-comment-author">Commit message</span></div><div class="pr-comment-body">Loading…</div></div>`
        : '';
    list.innerHTML = commitPlaceholder + renderCommentsList(comments);
    modal.showModal();

    if (pr.headRefOid) {
        try {
            const commit = await window.kubeDashboard.fetchCommitMessage(pr.repository, pr.headRefOid);
            const commitEl = list.querySelector('.pr-comment--commit');
            if (commitEl) {
                const date = commit.date ? new Date(commit.date).toLocaleString('no', { dateStyle: 'short', timeStyle: 'short' }) : '';
                commitEl.classList.remove('pr-comment--loading');
                commitEl.innerHTML = `<div class="pr-comment-header"><span class="pr-comment-author">Commit · ${escapeHtml(commit.author || '')}</span><span class="pr-comment-date">${escapeHtml(date)}</span></div><div class="pr-comment-body">${renderMarkdown(commit.message || '')}</div>`;
            }
        } catch {
            const commitEl = list.querySelector('.pr-comment--commit');
            if (commitEl) { commitEl.remove(); }
        }
    }
}

document.getElementById('prList').addEventListener('click', (e) => {
    const searchLink = e.target.closest('.search-pr-link[data-url], .trello-link[data-url], .pr-group-title[data-url]');
    if (searchLink) {
        e.preventDefault();
        window.kubeDashboard.openExternal(searchLink.dataset.url);
        return;
    }
    const commentsPill = e.target.closest('.pr-comments-pill');
    if (commentsPill) {
        e.stopPropagation();
        showPrCommentsModal(commentsPill.dataset.prKey);
        return;
    }
    const copyBtn = e.target.closest('.copy-errors-btn');
    if (copyBtn) {
        e.stopPropagation();
        const errDiv = copyBtn.closest('.pipeline-errors');
        const card = copyBtn.closest('.pr-card');
        const errors = errDiv?.dataset.errors ? JSON.parse(errDiv.dataset.errors) : [];
        const prUrl = card?.dataset.url || '';
        const prTitle = card?.querySelector('h3')?.textContent || '';
        const prMeta = card?.querySelector('.pr-meta')?.textContent || '';
        const header = [prTitle, prMeta, prUrl].filter(Boolean).join('\n');
        navigator.clipboard.writeText([header, ...errors].filter(Boolean).join('\n'));
        copyBtn.textContent = 'Copied!';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 2000);
        return;
    }
    if (e.target.closest('.pipeline-errors')) { e.stopPropagation(); return; }
    const link = e.target.closest('.pr-pipeline-link[data-url]');
    if (link) {
        e.stopPropagation();
        window.kubeDashboard.openExternal(link.dataset.url);
        return;
    }
    const approveBtn = e.target.closest('.pr-approve-btn');
    if (approveBtn) {
        e.stopPropagation();
        const row = approveBtn.closest('.pr-actions-row');
        const prNumber = Number(row.dataset.prNumber);
        const repoFullName = row.dataset.prRepo;
        clearBulkStatus(`${repoFullName}/${prNumber}`);
        approveBtn.disabled = true;
        approveBtn.textContent = 'Approving…';
        window.kubeDashboard.approvePr({ repoFullName, prNumber }).then((res) => {
            if (res.ok) {
                approvedPrKeys.add(`${repoFullName}/${prNumber}`);
                patchPrApproved(repoFullName, prNumber);
                row.innerHTML = `
                    <select class="pr-merge-method-select">
                        <option value="squash" selected>Squash</option>
                        <option value="merge">Merge</option>
                        <option value="rebase">Rebase</option>
                    </select>
                    <button class="pr-action-btn pr-merge-btn">Merge</button>`;
            } else {
                approveBtn.disabled = false;
                approveBtn.textContent = 'Approve';
                approveBtn.title = res.error || 'Failed to approve';
            }
        });
        return;
    }
    if (e.target.closest('.pr-merge-method-select')) { e.stopPropagation(); return; }
    const mergeBtn = e.target.closest('.pr-merge-btn');
    if (mergeBtn) {
        e.stopPropagation();
        const row = mergeBtn.closest('.pr-actions-row');
        const prNumber = Number(row.dataset.prNumber);
        const repoFullName = row.dataset.prRepo;
        clearBulkStatus(`${repoFullName}/${prNumber}`);
        const method = row.querySelector('.pr-merge-method-select')?.value || 'squash';
        mergeBtn.disabled = true;
        mergeBtn.textContent = 'Merging…';
        window.kubeDashboard.mergePr({ repoFullName, prNumber, method }).then((res) => {
            if (res.ok) {
                const prKey = `${repoFullName}/${prNumber}`;
                row.innerHTML = '<span class="pr-action-done">Merged ✓</span>';
                row.closest('.pr-card')?.classList.add('is-just-merged');
                justMergedPrKeys.add(prKey);
                setBulkStatus('merge', prKey, 'done');
                showToast(`Merged ${repoFullName}#${prNumber}`);
                setTimeout(() => {
                    bulkStatusByKey.delete(prKey);
                    justMergedPrKeys.delete(prKey);
                    patchPrMerged(repoFullName, prNumber);
                }, MERGED_LINGER_MS);
            } else {
                mergeBtn.disabled = false;
                mergeBtn.textContent = 'Merge';
                mergeBtn.title = res.error || 'Failed to merge';
            }
        });
        return;
    }
    const regenerateBtn = e.target.closest('.pr-regenerate-btn');
    if (regenerateBtn) {
        e.stopPropagation();
        const row = regenerateBtn.closest('.pr-actions-row--regenerate, .pr-actions-row');
        row.dataset.originalContent = row.innerHTML;
        row.innerHTML = `
            <span class="pr-action-confirm-label">Close PR? Dependabot will recreate it.</span>
            <button class="pr-action-btn pr-regenerate-confirm-btn">Confirm</button>
            <button class="pr-action-btn pr-action-btn--muted pr-regenerate-cancel-btn">Cancel</button>`;
        return;
    }
    const cancelBtn = e.target.closest('.pr-regenerate-cancel-btn');
    if (cancelBtn) {
        e.stopPropagation();
        const row = cancelBtn.closest('.pr-actions-row--regenerate, .pr-actions-row');
        const originalContent = row.dataset.originalContent;
        if (originalContent) { row.innerHTML = originalContent; }
        return;
    }
    const confirmBtn = e.target.closest('.pr-regenerate-confirm-btn');
    if (confirmBtn) {
        e.stopPropagation();
        const row = confirmBtn.closest('.pr-actions-row--regenerate, .pr-actions-row');
        const prNumber = Number(row.dataset.prNumber);
        const repoFullName = row.dataset.prRepo;
        clearBulkStatus(`${repoFullName}/${prNumber}`);
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Closing…';
        window.kubeDashboard.closePr({ repoFullName, prNumber }).then((res) => {
            if (res.ok) {
                row.innerHTML = '<span class="pr-action-done">Closed ✓ — dependabot will recreate</span>';
            } else {
                row.innerHTML = `<button class="pr-action-btn pr-action-btn--muted pr-regenerate-btn">Close</button>`;
                row.querySelector('.pr-regenerate-btn').title = res.error || 'Failed to close';
            }
        });
        return;
    }
    const card = e.target.closest('.pr-card[data-url]');
    if (card) { window.kubeDashboard.openExternal(card.dataset.url); }
});

// Checkbox change — update selection state
document.getElementById('prList').addEventListener('change', (e) => {
    const cb = e.target.closest('.pr-select-cb');
    if (!cb) { return; }
    if (cb.checked) { selectedPrKeys.add(cb.dataset.prKey); }
    else { selectedPrKeys.delete(cb.dataset.prKey); }
    updateBulkBar();
});

// Group-by toggles (repo / card)
for (const [id, mode] of [['prGroupByRepo', 'repo'], ['prGroupByCard', 'card']]) {
    document.getElementById(id).addEventListener('click', () => {
        prGroupBy = prGroupBy === mode ? null : mode;
        document.getElementById('prGroupByRepo').classList.toggle('is-active', prGroupBy === 'repo');
        document.getElementById('prGroupByCard').classList.toggle('is-active', prGroupBy === 'card');
        if (latestPrData) { renderPrView(latestPrData); }
    });
}

// Bulk select-all checkbox
document.getElementById('prBulkSelectAll').addEventListener('change', (e) => {
    const checked = e.target.checked;
    document.querySelectorAll('#prList .pr-select-cb').forEach((cb) => {
        cb.checked = checked;
        if (checked) { selectedPrKeys.add(cb.dataset.prKey); }
        else { selectedPrKeys.delete(cb.dataset.prKey); }
    });
    updateBulkBar();
});

function clearSelection() {
    selectedPrKeys.clear();
    document.querySelectorAll('#prList .pr-select-cb').forEach((cb) => { cb.checked = false; });
    updateBulkBar();
}

function updateBulkBar() {
    const bar = document.getElementById('prBulkBar');
    bar.classList.toggle('hidden', activePrTab !== 'dependabot' && activePrTab !== 'iac');
    const allCbs = [...document.querySelectorAll('#prList .pr-select-cb')];
    allCbs.forEach((cb) => { cb.checked = selectedPrKeys.has(cb.dataset.prKey); });
    const count = allCbs.filter((cb) => cb.checked).length;
    const total = allCbs.length;
    const countLabel = count === 0 ? (total > 0 ? `Select all (${total})` : 'No PRs') : `${count} of ${total} selected`;
    document.getElementById('prBulkCount').textContent = countLabel;
    const selectAll = document.getElementById('prBulkSelectAll');
    selectAll.indeterminate = count > 0 && count < total;
    selectAll.checked = total > 0 && count === total;
    const approvedCount = allCbs.filter((cb) => selectedPrKeys.has(cb.dataset.prKey) && cb.dataset.prApproved === '1').length;
    const mergeBtn = document.getElementById('prBulkMerge');
    const buttons = { approve: 'prBulkApprove', close: 'prBulkClose', merge: 'prBulkMerge' };
    for (const [action, id] of Object.entries(buttons)) {
        const btn = document.getElementById(id);
        btn.disabled = (action === 'merge' ? approvedCount : count) === 0 || bulkActionRunning !== null;
        if (bulkActionRunning === action) { btn.textContent = `${BULK_STATUS[action].verb} ${bulkProgress.done} of ${bulkProgress.total}…`; }
    }
    if (bulkActionRunning !== 'merge') {
        mergeBtn.textContent = approvedCount > 0 ? `Merge approved (${approvedCount})` : 'Merge approved';
    }
    if (bulkActionRunning !== 'approve') { document.getElementById('prBulkApprove').textContent = 'Approve'; }
    if (bulkActionRunning !== 'close') { document.getElementById('prBulkClose').textContent = 'Close'; }
}

function clearBulkStatus(prKey) {
    bulkStatusByKey.delete(prKey);
    const cb = [...document.querySelectorAll('#prList .pr-select-cb')].find((c) => c.dataset.prKey === prKey);
    cb?.closest('.pr-card')?.querySelector('.bulk-status-pill')?.remove();
}

function shortErrorMessage(message) {
    const lines = String(message || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('Command failed:'));
    return lines.at(-1) || 'unknown error';
}

function renderBulkStatusPill(prKey) {
    const status = bulkStatusByKey.get(prKey);
    if (!status) { return ''; }
    const titleAttr = status.title ? ` title="${escapeHtml(status.title)}"` : '';
    return `<span class="status-pill bulk-status-pill ${status.cls}"${titleAttr}>${escapeHtml(status.label)}</span>`;
}

function setBulkStatus(action, prKey, state, error) {
    const labels = BULK_STATUS[action];
    const cls = { queued: 'is-draft', running: 'is-progressing is-bulk-running', done: labels.doneClass, failed: 'is-failed' }[state];
    const label = state === 'failed' ? 'Failed' : labels[state];
    bulkStatusByKey.set(prKey, { state, cls, label, title: error || null });
    const cb = [...document.querySelectorAll('#prList .pr-select-cb')].find((c) => c.dataset.prKey === prKey);
    const pillRow = cb?.closest('.pr-card')?.querySelector('.deployment-pill-row');
    if (!pillRow) { return; }
    pillRow.querySelector('.bulk-status-pill')?.remove();
    pillRow.insertAdjacentHTML('afterbegin', renderBulkStatusPill(prKey));
}

function collectSelectedCbs() {
    return [...document.querySelectorAll('#prList .pr-select-cb')].filter((cb) => selectedPrKeys.has(cb.dataset.prKey));
}

async function runBulkAction(action) {
    if (bulkActionRunning) { return; }
    const cbs = collectSelectedCbs();
    const targets = (action === 'merge' ? cbs.filter((cb) => cb.dataset.prApproved === '1') : cbs)
        .map((cb) => ({ key: cb.dataset.prKey, repoFullName: cb.dataset.prRepo, prNumber: Number(cb.dataset.prNumber) }));
    if (targets.length === 0) { return; }
    bulkActionRunning = action;
    bulkProgress = { done: 0, total: targets.length };
    bulkStatusByKey.clear();
    document.querySelectorAll('#prList .bulk-status-pill').forEach((pill) => pill.remove());
    targets.forEach((t) => setBulkStatus(action, t.key, 'queued'));
    updateBulkBar();

    const runOne = async (target) => {
        setBulkStatus(action, target.key, 'running');
        try {
            const value = await runAction(target);
            setBulkStatus(action, target.key, 'done');
            return value;
        } catch (err) {
            setBulkStatus(action, target.key, 'failed', shortErrorMessage(err.message));
            throw err;
        } finally {
            bulkProgress.done++;
            updateBulkBar();
        }
    };
    const runAction = async ({ key, repoFullName, prNumber }) => {
        if (action === 'approve') {
            const res = await window.kubeDashboard.approvePr({ repoFullName, prNumber });
            if (!res.ok) { throw new Error(res.error || 'Failed to approve'); }
            approvedPrKeys.add(key);
            const cb = [...document.querySelectorAll('#prList .pr-select-cb')].find((c) => c.dataset.prKey === key);
            if (cb) { cb.dataset.prApproved = '1'; }
            return { action: 'approved', repoFullName, prNumber };
        }
        if (action === 'close') {
            const res = await window.kubeDashboard.closePr({ repoFullName, prNumber });
            if (!res.ok) { throw new Error(res.error || 'Failed to close'); }
            return null;
        }
        const res = await window.kubeDashboard.mergePr({ repoFullName, prNumber, method: 'squash' });
        if (!res.ok) { throw new Error(res.error || 'Failed to merge'); }
        return { action: 'merged', repoFullName, prNumber };
    };
    const results = action === 'merge'
        ? await runSequentialPerGroup(targets, (t) => t.repoFullName, runOne)
        : await Promise.allSettled(targets.map(runOne));
    const failed = targets
        .map((t, i) => ({ ...t, result: results[i] }))
        .filter((t) => t.result.status === 'rejected')
        .map(({ result, ...t }) => ({ ...t, error: shortErrorMessage(result.reason?.message) }));

    // Apply all patches to latestPrData first, then render once
    if (latestPrData) {
        const mergedAt = new Date().toISOString();
        for (const r of results) {
            const patch = r.value;
            if (!patch) { continue; }
            const url = `https://github.com/${patch.repoFullName}/pull/${patch.prNumber}`;
            if (patch.action === 'approved') {
                for (const list of [latestPrData.pullRequests, latestPrData.dependabotPullRequests, latestPrData.iacPullRequests]) {
                    const pr = (list || []).find((p) => p.url === url);
                    if (pr) { pr.reviewDecision = 'APPROVED'; }
                }
            } else if (patch.action === 'merged') {
                for (const key of ['pullRequests', 'dependabotPullRequests', 'iacPullRequests']) {
                    if (!latestPrData[key]) { continue; }
                    const idx = latestPrData[key].findIndex((p) => p.url === url);
                    if (idx !== -1) {
                        const [pr] = latestPrData[key].splice(idx, 1);
                        pr.mergedAt = mergedAt;
                        latestPrData.mergedPullRequests = [pr, ...(latestPrData.mergedPullRequests || [])];
                    }
                }
            }
        }
        if (results.some((r) => r.value)) {
            renderPrView(latestPrData);
            updatePrNavCount(latestPrData);
        }
    }

    bulkActionRunning = null;
    for (const [key, status] of bulkStatusByKey) {
        if (status.state !== 'failed') { bulkStatusByKey.delete(key); }
    }
    document.querySelectorAll('#prList .bulk-status-pill:not(.is-failed)').forEach((pill) => pill.remove());
    if (action !== 'approve') {
        const failedKeys = new Set(failed.map((t) => t.key));
        targets.filter((t) => !failedKeys.has(t.key)).forEach((t) => selectedPrKeys.delete(t.key));
    }
    updateBulkBar();
    if (failed.length > 0) {
        const first = failed[0];
        console.error('[prs] bulk', action, 'failed', failed);
        showToast(`${failed.length} of ${targets.length} failed (${first.repoFullName}#${first.prNumber}: ${first.error})`, 'error');
    }
    if (action === 'close') { window.kubeDashboard.clearPrCache?.(); refreshPullRequests(true); }
}

document.getElementById('dependabotInactivityWarning').querySelector('.warn-panel-dismiss').addEventListener('click', () => {
    const banner = document.getElementById('dependabotInactivityWarning');
    banner.dataset.dismissed = '1';
    banner.classList.add('hidden');
    try { localStorage.setItem('kube-dashboard:dependabot-warning-dismissed', new Date().toDateString()); } catch {}
});

(() => {
    try {
        const dismissed = localStorage.getItem('kube-dashboard:dependabot-warning-dismissed');
        if (dismissed === new Date().toDateString()) {
            const banner = document.getElementById('dependabotInactivityWarning');
            if (banner) { banner.dataset.dismissed = '1'; }
        }
    } catch {}
})();

document.getElementById('prBulkApprove').addEventListener('click', () => runBulkAction('approve'));
document.getElementById('prBulkClose').addEventListener('click', () => runBulkAction('close'));
document.getElementById('prBulkMerge').addEventListener('click', () => runBulkAction('merge'));

function unionByUrl(...lists) {
    const seen = new Set();
    return lists.filter(Boolean).flat().filter((pr) => !seen.has(pr.url) && seen.add(pr.url));
}

function mergePrResults(results) {
    const dedup = (arr) => {
        const seen = new Set();
        return arr.filter((pr) => !seen.has(pr.url) && seen.add(pr.url));
    };
    const tag = (arr, ns) => arr.map((pr) => ({ ...pr, _teamNamespace: ns }));
    return {
        pullRequests: dedup(results.flatMap((r) => tag(r.data.pullRequests || [], r.namespace))),
        dependabotPullRequests: dedup(results.flatMap((r) => tag(r.data.dependabotPullRequests || [], r.namespace))),
        iacPullRequests: dedup(results.flatMap((r) => tag(r.data.iacPullRequests || [], r.namespace))),
        mergedPullRequests: dedup(results.flatMap((r) => tag(r.data.mergedPullRequests || [], r.namespace))),
        mergedYesterdayPullRequests: dedup(results.flatMap((r) => tag(r.data.mergedYesterdayPullRequests || [], r.namespace))),
        mergedDependabotPullRequests: dedup(results.flatMap((r) => tag(r.data.mergedDependabotPullRequests || [], r.namespace))),
        mergedYesterdayDependabotPullRequests: dedup(results.flatMap((r) => tag(r.data.mergedYesterdayDependabotPullRequests || [], r.namespace))),
        mergedIacPullRequests: dedup(results.flatMap((r) => tag(r.data.mergedIacPullRequests || [], r.namespace))),
        mergedYesterdayIacPullRequests: dedup(results.flatMap((r) => tag(r.data.mergedYesterdayIacPullRequests || [], r.namespace))),
        repositories: [...new Set(results.flatMap((r) => r.data.repositories || []))],
    };
}

async function checkDependabotInactivity(config) {
    const banner = document.getElementById('dependabotInactivityWarning');
    if (!banner) { return; }
    if (!config.dependabotInactivityWarning) {
        dependabotInactiveWarning = false;
        banner.classList.add('hidden');
        return;
    }
    try {
        const from = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        console.log('[dependabot-check] config:', config.dependabotInactivityWarning, 'org:', config.githubOrg, 'topic:', config.githubTopic, 'from:', from);
        const topic = config.githubTopic || config.teams?.[0]?.githubTopic || config.namespace;
        const { mergedRangePullRequests } = await window.kubeDashboard.fetchMergedPrsForRange({
            org: config.githubOrg, topic,
            watchedRepos: config.watchedRepos, from, author: 'app/dependabot', limit: 500,
        });
        console.log('[dependabot-check] merged PRs:', mergedRangePullRequests.length);
        const activeRepos = new Set(mergedRangePullRequests.map((pr) => pr.repository?.split('/')?.[1] || pr.repository));
        const allRepos = (latestPrData?.repositories || []).map((r) => (typeof r === 'string' ? r : r.nameWithOwner)).map((r) => r.split('/').pop());
        console.log('[dependabot-check] allRepos:', allRepos, 'activeRepos:', [...activeRepos]);
        const stale = allRepos.filter((r) => !activeRepos.has(r)).sort();
        console.log('[dependabot-check] stale:', stale);
        dependabotInactiveWarning = stale.length > 0;
        if (dependabotInactiveWarning) {
            const list = stale.map((r) => `<div class="dependabot-warning-repo">– ${escapeHtml(r)}</div>`).join('');
            banner.querySelector('.dependabot-warning-text').innerHTML = `<div class="dependabot-warning-header">No Dependabot PRs merged in the last month</div>${list}`;
        }
    } catch (err) {
        console.log('[dependabot-check] error:', err);
        dependabotInactiveWarning = false;
    }
    if (!dependabotInactiveWarning) { banner.classList.add('hidden'); return; }
    if (activePrTab === 'dependabot' && !banner.dataset.dismissed) { banner.classList.remove('hidden'); }
}

async function refreshEnvDeployments(config, contextKey) {
    const context = config.envContexts?.[contextKey];
    if (!context) { return new Map(); }
    const teamNamespaces = (config.teams || []).map((t) => t.namespace).filter(Boolean);
    if (!teamNamespaces.length) { return new Map(); }
    const results = await Promise.allSettled(
        teamNamespaces.map((ns) => window.kubeDashboard.fetchDeployments({ ...config, context, namespace: ns }))
    );
    const deps = results.filter((r) => r.status === 'fulfilled').flatMap((r) => r.value);
    const byBranch = new Map();
    for (const dep of deps) {
        const branch = dep.rollouts?.[0]?.branch;
        if (branch) {
            if (dep.imageRepoName) { byBranch.set(`${dep.imageRepoName}/${branch}`, dep); }
            if (!dep.imageRepoName) { byBranch.set(branch, dep); }
        }
    }
    return byBranch;
}

async function refreshQaDeployments(config) {
    qaDeploymentsByBranch = await refreshEnvDeployments(config, 'qa');
    if (latestPrData) { renderPrView(latestPrData); }
}

async function refreshTestDeployments(config) {
    testDeploymentsByBranch = await refreshEnvDeployments(config, 'test');
    if (latestPrData) { renderPrView(latestPrData); }
}

async function refreshPullRequests(force = false) {
    if (prRefreshInProgress) { return; }
    if (latestPrData && !force) { renderPrView(latestPrData); return; }

    const config = loadConfig();
    const teams = (config.teams || []).filter((t) => t.namespace);
    if (!config.githubOrg || teams.length === 0) {
        document.getElementById('prList').innerHTML = '<p class="empty-state">Set GitHub org and at least one team in Settings to load pull requests.</p>';
        document.getElementById('prStatusPanel').textContent = 'Not configured';
        return;
    }

    prRefreshInProgress = true;
    // Clear stale data when team config changes so old PRs don't bleed into new team's partial renders
    const refreshKey = teams.map((t) => `${config.githubOrg}/${t.githubTopic || t.namespace}`).join(',');
    if (latestPrData?._refreshKey && latestPrData._refreshKey !== refreshKey) { latestPrData = null; }
    const loadingBar = document.getElementById('prLoadingBar');
    if (loadingBar) { loadingBar.style.width = '2%'; loadingBar.classList.add('is-active'); }
    document.getElementById('prStatusPanel').textContent = 'Loading…';

    const offProgress = window.kubeDashboard.onPrProgress?.((pct) => {
        if (prRefreshInProgress && loadingBar) { loadingBar.style.width = `${pct}%`; }
    });
    let mergedFromPartial = null; // set when merged partial arrives during this fetch

    const offPartial = window.kubeDashboard.onPrPartial?.((partial) => {
        if (!prRefreshInProgress && partial.type !== 'merged' && partial.type !== 'checks') { return; }
        if (partial.type === 'open') {
            // Preserve known check status — partial PRs arrive with checkStatus:'none' until enriched
            const knownChecks = new Map((latestPrData?.pullRequests || []).map((pr) => [pr.url, { checkStatus: pr.checkStatus, checkStatusLabel: pr.checkStatusLabel }]));
            const withChecks = (prs) => prs.map((pr) => {
                const known = knownChecks.get(pr.url);
                return known && pr.checkStatus === 'none' ? { ...pr, ...known } : pr;
            });
            // Merge freshly fetched open PRs with old data for repos not yet fetched
            const fetchedRepos = new Set(partial.repositories || []);
            const view = {
                ...latestPrData,
                pullRequests: [
                    ...withChecks(partial.pullRequests || []),
                    ...(latestPrData?.pullRequests || []).filter((pr) => !fetchedRepos.has(pr.repository)),
                ],
                dependabotPullRequests: latestPrData?.dependabotPullRequests || [],
                iacPullRequests: latestPrData?.iacPullRequests || [],
                mergedPullRequests: latestPrData?.mergedPullRequests || [],
                mergedYesterdayPullRequests: latestPrData?.mergedYesterdayPullRequests || [],
                repositories: partial.repositories || [],
                partial: true,
            };
            renderPrView(view);
        } else if (partial.type === 'dependabot') {
            const view = { ...latestPrData, dependabotPullRequests: partial.dependabotPullRequests || [], partial: true };
            renderPrView(view);
            updatePrNavCount(view);
        } else if (partial.type === 'iac') {
            const view = { ...latestPrData, iacPullRequests: partial.iacPullRequests || [], partial: true };
            renderPrView(view);
            updatePrNavCount(view);
        } else if (partial.type === 'merged') {
            mergedFromPartial = { mergedPullRequests: partial.mergedPullRequests || [], mergedYesterdayPullRequests: partial.mergedYesterdayPullRequests || [] };
            latestPrData = { ...latestPrData, ...mergedFromPartial, partial: true };
            renderPrView(latestPrData);
            updatePrNavCount(latestPrData);
            // Merged arrived — safe to unregister now if fetch is already done
            if (!prRefreshInProgress) { offPartial?.(); }
        } else if (partial.type === 'checks' && partial.pr) {
            // Patch just the check-pill on the matching card — no full re-render needed
            const { url, checkStatus, checkStatusLabel } = partial.pr;
            const cards = document.querySelectorAll(`.pr-card[data-url="${CSS.escape(url)}"]`);
            window.kubeDashboard.log(`checks partial received — ${cards.length} card(s) for ${url} → ${checkStatus}`);
            for (const card of cards) {
                const pill = card.querySelector('.check-pill');
                if (pill) {
                    const cls = { success: 'is-success', failure: 'is-failure', pending: 'is-pending', none: 'is-none' }[checkStatus] || 'is-none';
                    pill.className = `check-pill ${cls}`;
                    pill.textContent = checkStatusLabel || 'No checks';
                }
                // Also update the stored html so reconciler doesn't revert it
                const newHtml = card.dataset.prHtml?.replace(/check-pill [^"]*">[^<]*</, `check-pill ${({ success: 'is-success', failure: 'is-failure', pending: 'is-pending', none: 'is-none' }[checkStatus] || 'is-none')}">${checkStatusLabel || 'No checks'}<`);
                if (newHtml) { card.dataset.prHtml = newHtml; }
            }
            // Update latestPrData so future re-renders have the right status (human, dependabot, iac)
            if (latestPrData) {
                const pr = (latestPrData.pullRequests || []).find((p) => p.url === url)
                    || (latestPrData.dependabotPullRequests || []).find((p) => p.url === url)
                    || (latestPrData.iacPullRequests || []).find((p) => p.url === url);
                if (pr) { pr.checkStatus = checkStatus; pr.checkStatusLabel = checkStatusLabel; }
            }
        }
    });

    try {
        const fetches = teams.map((team) =>
            window.kubeDashboard.fetchPullRequests({
                org: config.githubOrg,
                topic: team.githubTopic || team.namespace,
                watchedRepos: [],
                namespace: team.namespace,
            }).then((data) => ({ data, namespace: team.namespace }))
        );
        const settled = await Promise.allSettled(fetches);
        const succeeded = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
        if (succeeded.length === 0) { throw new Error(settled[0]?.reason?.message || 'All fetches failed'); }
        const multiTeam = teams.length > 1;
        const data = mergePrResults(succeeded, multiTeam);
        notifyNewPrs(data.pullRequests);
        // Merged lists only grow within a day, so union the sources rather than picking one.
        // Each is incomplete on its own: this fetch reports no merged PRs for repos whose
        // background merged phase is still running, the background phase arrives later, and
        // the previous list covers what neither has refetched. Preferring any single source
        // dropped freshly merged PRs, which then lingered on the open tab.
        latestPrData = {
            ...data,
            mergedPullRequests: unionByUrl(mergedFromPartial?.mergedPullRequests, data.mergedPullRequests, latestPrData?.mergedPullRequests),
            mergedYesterdayPullRequests: unionByUrl(mergedFromPartial?.mergedYesterdayPullRequests, data.mergedYesterdayPullRequests, latestPrData?.mergedYesterdayPullRequests),
            _refreshKey: refreshKey,
        };
        renderPrView(latestPrData);
        if (document.getElementById('feedView') && !document.getElementById('feedView').classList.contains('hidden')) {
            feedEvents = buildFeedEvents();
            renderFeed(document.getElementById('feedSearch')?.value);
        }
        setLastUpdated();
        updatePrNavCount(latestPrData);
        refreshQaDeployments(config).catch(() => {});
        refreshTestDeployments(config).catch(() => {});
        checkDependabotInactivity(config).catch((e) => console.error('[dependabot-check] uncaught:', e));
    } catch (err) {
        const message = err?.message || String(err);
        const statusPanel = document.getElementById('prStatusPanel');
        if (latestPrData) {
            renderPrView(latestPrData);
            statusPanel.textContent = `Refresh failed, showing earlier data: ${message.split('\n')[0]}`;
        } else {
            document.getElementById('prList').innerHTML = `<div class="error-panel"><strong>Failed to load pull requests</strong><pre>${escapeHtml(message)}</pre></div>`;
            statusPanel.textContent = 'Refresh failed';
        }
    } finally {
        prRefreshInProgress = false;
        offProgress?.();
        // Keep offPartial alive until merged partial arrives (background fetch may still be running).
        // It unregisters itself when merged partial comes in, or we clean up here if it already has.
        if (mergedFromPartial !== null) { offPartial?.(); }
        if (loadingBar) {
            loadingBar.style.width = '100%';
            setTimeout(() => { loadingBar.classList.remove('is-active'); loadingBar.style.width = '0%'; }, 300);
        }
    }
}

function countMergedForSub(data) {
    const today = getLocalDateKey();
    const seen = new Set();
    return [
        ...(data.mergedPullRequests || []),
        ...(data.mergedDependabotPullRequests || []),
        ...(data.mergedYesterdayPullRequests || []),
        ...(data.mergedYesterdayDependabotPullRequests || []),
    ].filter((pr) => {
        if (!pr.mergedAt || getLocalDateKey(pr.mergedAt) !== today) { return false; }
        if (seen.has(pr.url)) { return false; }
        seen.add(pr.url);
        return true;
    }).length;
}

function updatePrNavCount(data) {
    const count = document.getElementById('pullRequestsCount');
    count.textContent = data.pullRequests.length;
    count.style.background = '';
    count.style.color = '';

    const iacCount = data.iacPullRequests?.length || 0;
    const tabCounts = {
        tabCountOpen: data.pullRequests.length,
        tabCountMerged: countMergedForSub(data),
        tabCountDependabot: data.dependabotPullRequests?.length || 0,
        tabCountIac: iacCount,
    };
    const iacTab = document.getElementById('prTabIac');
    if (iacTab) { iacTab.classList.toggle('hidden', iacCount === 0); }
    for (const [id, n] of Object.entries(tabCounts)) {
        const el = document.getElementById(id);
        if (el) { el.textContent = n; }
    }
}

function getPrsForTab(data) {
    if (activePrTab === 'merged') {
        const seen = new Set();
        const dedup = (arr) => (arr || []).filter((p) => { if (seen.has(p.url)) { return false; } seen.add(p.url); return true; });
        const all = [
            ...dedup(data.mergedPullRequests),
            ...dedup(data.mergedDependabotPullRequests),
            ...dedup(data.mergedYesterdayPullRequests),
            ...dedup(data.mergedYesterdayDependabotPullRequests),
        ];
        if (activeMergedSub === 'today') {
            const today = getLocalDateKey();
            return all.filter((pr) => pr.mergedAt && getLocalDateKey(pr.mergedAt) === today);
        }
        if (activeMergedSub === 'yesterday') {
            const d = new Date(); d.setDate(d.getDate() - 1);
            const yesterday = getLocalDateKey(d);
            return all.filter((pr) => pr.mergedAt && getLocalDateKey(pr.mergedAt) === yesterday);
        }
        if (activeMergedSub === 'search') {
            return mergedSearchPrs || [];
        }
        return all;
    }
    // Build a set of merged PR URLs so stale cache entries don't bleed into open/dependabot tabs
    const mergedUrls = new Set([
        ...(data.mergedPullRequests || []).map((p) => p.url),
        ...(data.mergedDependabotPullRequests || []).map((p) => p.url),
        ...(data.mergedYesterdayPullRequests || []).map((p) => p.url),
        ...(data.mergedYesterdayDependabotPullRequests || []).map((p) => p.url),
    ]);
    if (activePrTab === 'dependabot') { return (data.dependabotPullRequests || []).filter((p) => !mergedUrls.has(p.url)); }
    if (activePrTab === 'iac') { return (data.iacPullRequests || []).filter((p) => !mergedUrls.has(p.url)); }
    return (data.pullRequests || []).filter((p) => !mergedUrls.has(p.url));
}

function matchesPrFilter(pr) {
    if (activePrFilter === 'human') { return !isDependabotPr(pr); }
    if (activePrFilter === 'dependabot') { return isDependabotPr(pr); }
    if (activePrFilter === 'opened-today') { return getLocalDateKey(pr.createdAt) === getLocalDateKey(); }
    if (activePrFilter === 'approved') { return pr.reviewDecision === 'APPROVED' && !pr.isDraft; }
    if (activePrFilter === 'review-required') { return pr.reviewDecision === 'REVIEW_REQUIRED' && !pr.isDraft; }
    if (activePrFilter === 'changes-requested') { return pr.reviewDecision === 'CHANGES_REQUESTED' && !pr.isDraft; }
    if (activePrFilter === 'draft') { return Boolean(pr.isDraft); }
    if (activePrFilter === 'checks-passing') { return pr.checkStatus === 'success'; }
    if (activePrFilter === 'checks-failing') { return pr.checkStatus === 'failure'; }
    return true;
}

function getPrReviewLabel(pr) {
    if (pr.isDraft) { return 'Draft'; }
    return { APPROVED: 'Approved', CHANGES_REQUESTED: 'Changes requested', REVIEW_REQUIRED: 'Review required' }[pr.reviewDecision] || 'Open';
}

function getPrReviewClass(pr) {
    if (pr.isDraft) { return 'is-draft'; }
    return { APPROVED: 'is-approved', CHANGES_REQUESTED: 'is-changes-requested', REVIEW_REQUIRED: 'is-pending' }[pr.reviewDecision] || 'is-open';
}

function getPrAgeDetails(createdAt) {
    if (!createdAt) { return null; }
    const hours = Math.max(0, Math.floor((Date.now() - new Date(createdAt).getTime()) / 3_600_000));
    const days = Math.floor(hours / 24);
    if (hours < 24) { return null; }
    const label = `${days}d old`;
    const cssClass = days >= 14 ? 'is-critical' : days >= 7 ? 'is-warning' : 'is-notice';
    return { cssClass, label };
}

function getPipelineStatusForPr(pr) {
    const runs = window._lastPipelineRuns;
    if (!runs) { return null; }
    const prNumber = pr.number;
    const mergedAt = pr.mergedAt ? new Date(pr.mergedAt) : null;

    const prMatching = runs.filter((r) => r.sourceBranch === `PR #${prNumber}` || r.trigger === `PR #${prNumber}`);
    if (prMatching.length) {
        const latest = prMatching.sort((a, b) => new Date(b.startTime) - new Date(a.startTime))[0];
        if (latest.status === 'inProgress') { return { label: 'Pipeline running', cls: 'is-progressing', url: latest.url }; }
        if (latest.result === 'succeeded') { return { label: 'Pipeline passed', cls: 'is-healthy', url: latest.url }; }
        if (latest.result === 'failed') { return { label: 'Pipeline failed', cls: 'is-failed', url: latest.url }; }
        if (latest.result === 'canceled') { return { label: 'Pipeline canceled', cls: 'is-scaled-down', url: latest.url }; }
    }

    if (mergedAt) {
        const repoShort = pr.repository?.split('/').pop()?.toLowerCase();
        const postMerge = runs.filter((r) => {
            if (!repoShort) { return false; }
            const runRepo = (r.repoName || '').toLowerCase();
            if (runRepo !== repoShort) { return false; }
            const runTime = r.startTime ? new Date(r.startTime) : null;
            return runTime && runTime >= mergedAt;
        }).sort((a, b) => new Date(b.startTime) - new Date(a.startTime));
        if (postMerge.length) {
            const latest = postMerge[0];
            if (latest.status === 'inProgress') { return { label: 'Pipeline running', cls: 'is-progressing', url: latest.url }; }
            if (latest.result === 'succeeded') { return { label: 'Pipeline passed', cls: 'is-healthy', url: latest.url }; }
            if (latest.result === 'failed') { return { label: 'Pipeline failed', cls: 'is-failed', url: latest.url }; }
            if (latest.result === 'canceled') { return { label: 'Pipeline canceled', cls: 'is-scaled-down', url: latest.url }; }
        }
    }

    return null;
}

function getDeploymentStatusForPr(pr) {
    if (!latestDeployments.length) { return null; }
    const repoName = pr.repository?.split('/').pop()?.toLowerCase();
    if (!repoName) { return null; }
    const dep = latestDeployments.find((d) => d.imageRepoName?.toLowerCase() === repoName);
    if (!dep) { return null; }
    const statusLabel = getStatusLabel(dep.status);
    const cls = dep.status === 'healthy' ? 'is-healthy' :
        dep.status === 'progressing' ? 'is-progressing' : 'is-failed';
    return { label: `Deployed · ${statusLabel}`, cls };
}

// In-place DOM reconciler for the PR list. Avoids replacing unchanged cards (prevents blink).
// orderedItems: Array<{ key: string, html: string } | { heading: string }>
function renderSearchTable(list, prs) {
    if (prs.length === 0) {
        list.innerHTML = `<p class="empty-state">${mergedSearchPrs === null ? 'Set filters and press Search.' : 'No pull requests found.'}</p>`;
        return;
    }

    const escCsv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const toRow = (pr) => {
        const repo = pr.repository || pr.nameWithOwner?.split('/')[1] || '';
        const author = pr.author?.login || pr.author || '';
        const mergedAt = pr.mergedAt ? new Date(pr.mergedAt).toLocaleString() : '';
        return { repo, title: pr.title || '', author, mergedAt, url: pr.url || '' };
    };

    const rows = [...prs].sort((a, b) => String(b.mergedAt).localeCompare(String(a.mergedAt))).map(toRow);

    const exportCsv = () => {
        const header = 'Repo,Title,Author,Merged at,URL';
        const body = rows.map((r) => [r.repo, r.title, r.author, r.mergedAt, r.url].map(escCsv).join(',')).join('\n');
        const blob = new Blob([header + '\n' + body], { type: 'text/csv' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `pr-search-${new Date().toISOString().slice(0, 10)}.csv`;
        a.click();
        URL.revokeObjectURL(a.href);
    };

    const tableHtml = `
        <div class="search-table-container">
        <div class="search-table-toolbar">
            <span class="search-table-count">${rows.length} PR${rows.length !== 1 ? 's' : ''}</span>
            <button class="search-table-export" id="searchCsvExport">Export CSV</button>
        </div>
        <div class="search-table-wrap">
        <table class="search-table">
            <thead><tr><th>Repo</th><th>Title</th><th>Author</th><th>Merged</th></tr></thead>
            <tbody>${rows.map((r) => `<tr>
                <td class="search-td-repo">${escapeHtml(r.repo)}</td>
                <td class="search-td-title"><a href="#" class="search-pr-link" data-url="${escapeHtml(r.url)}">${escapeHtml(r.title)}</a></td>
                <td class="search-td-author">${escapeHtml(r.author)}</td>
                <td class="search-td-date">${escapeHtml(r.mergedAt)}</td>
            </tr>`).join('')}</tbody>
        </table>
        </div>
        </div>`;

    list.innerHTML = tableHtml;
    list.querySelector('#searchCsvExport').addEventListener('click', exportCsv);
}

function reconcilePrList(list, orderedItems) {
    const tmp = document.createElement('div');
    const desiredNodes = orderedItems.map((item) => {
        if (item.headerHtml !== undefined) {
            tmp.innerHTML = item.headerHtml;
            const el = tmp.firstElementChild;
            el.dataset.headingKey = item.headingKey;
            el.dataset.prHtml = item.headerHtml;
            return el;
        }
        if (item.heading !== undefined) {
            const el = document.createElement('div');
            el.className = 'team-group-heading';
            el.textContent = item.heading;
            el.dataset.headingKey = item.headingKey || item.heading;
            if (item.url) {
                const link = document.createElement('span');
                link.className = 'trello-link';
                link.dataset.url = item.url;
                link.textContent = 'Trello ↗';
                el.append(' ', link);
            }
            return el;
        }
        tmp.innerHTML = item.html;
        const el = tmp.firstElementChild;
        el.dataset.prKey = item.key;
        el.dataset.prHtml = item.html; // store for equality check
        return el;
    });

    // Build map of existing nodes by key
    const existing = new Map();
    for (const child of list.children) {
        const k = child.dataset.prKey || ('h:' + child.dataset.headingKey);
        if (k) { existing.set(k, child); }
    }

    // Reconcile: insert/update nodes in order, then remove leftovers
    let refNode = list.firstChild;
    for (const desired of desiredNodes) {
        const k = desired.dataset.prKey || ('h:' + desired.dataset.headingKey);
        const live = existing.get(k);
        if (live) {
            // Update in-place only if content changed
            if (desired.dataset.prHtml && live.dataset.prHtml !== desired.dataset.prHtml) {
                live.dataset.prHtml = desired.dataset.prHtml;
                // Patch only the changed children to avoid destroying avatar <img> nodes
                patchPrCard(live, desired);
            }
            if (live !== refNode) { list.insertBefore(live, refNode); }
            else { refNode = live.nextSibling; }
            existing.delete(k);
        } else {
            list.insertBefore(desired, refNode || null);
        }
    }
    // Remove nodes no longer in the list
    for (const old of existing.values()) { old.remove(); }
}

// Patch changed sub-elements of a PR card without touching the avatar column (preserves loaded img).
function patchPrCard(live, desired) {
    live.className = desired.className;
    if (!live.dataset.prKey) {
        live.innerHTML = desired.innerHTML;
        return;
    }
    const liveBody = live.querySelector('.pr-card-body');
    const desiredBody = desired.querySelector('.pr-card-body');
    if (liveBody && desiredBody && liveBody.innerHTML !== desiredBody.innerHTML) {
        liveBody.innerHTML = desiredBody.innerHTML;
    }
    // Sync data-pr-approved on the checkbox (approval state may have changed)
    const liveCb = live.querySelector('.pr-select-cb');
    const desiredCb = desired.querySelector('.pr-select-cb');
    if (liveCb && desiredCb) { liveCb.dataset.prApproved = desiredCb.dataset.prApproved; }
}

function renderPrView(data) {
    window.renderTrelloCardsIfVisible?.();
    const list = document.getElementById('prList');
    const prs = getPrsForTab(data);
    const isMergedTab = activePrTab === 'merged';
    const isDependabotTab = activePrTab === 'dependabot';

    const openCount = data.pullRequests?.length ?? 0;
    const statusEl = document.getElementById('prStatusPanel');
    if (statusEl) {
        if (isMergedTab) {
            const mergedCount = prs.length;
            statusEl.textContent = `${mergedCount} merged PR${mergedCount !== 1 ? 's' : ''}`;
        } else {
            statusEl.textContent = `${openCount} open PR${openCount !== 1 ? 's' : ''}`;
        }
    }

    const filterBar = document.getElementById('prFilterBar');
    filterBar.style.display = '';
    const openOnlyFilters = ['approved', 'review-required', 'draft'];
    const mergedOnlyFilters = ['human', 'dependabot'];
    document.querySelectorAll('.filter-chip[data-pr-filter]').forEach((chip) => {
        const f = chip.dataset.prFilter;
        if (isMergedTab) {
            chip.style.display = openOnlyFilters.includes(f) ? 'none' : '';
        } else {
            chip.style.display = mergedOnlyFilters.includes(f) ? 'none' : '';
        }
    });

    // Show group-by toggles on all tabs except merged search
    const showGroupToggle = !(isMergedTab && activeMergedSub === 'search');
    for (const [id, mode] of [['prGroupByRepo', 'repo'], ['prGroupByCard', 'card']]) {
        const groupToggle = document.getElementById(id);
        groupToggle.classList.toggle('hidden', !showGroupToggle);
        groupToggle.classList.toggle('is-active', prGroupBy === mode);
    }

    const counts = {
        'all': prs.length,
        'human': prs.filter((p) => !isDependabotPr(p)).length,
        'dependabot': prs.filter((p) => isDependabotPr(p)).length,
        'approved': prs.filter((p) => p.reviewDecision === 'APPROVED' && !p.isDraft).length,
        'review-required': prs.filter((p) => p.reviewDecision === 'REVIEW_REQUIRED' && !p.isDraft).length,
        'draft': prs.filter((p) => p.isDraft).length,
    };
    document.querySelectorAll('.filter-chip[data-pr-filter]').forEach((chip) => {
        const span = chip.querySelector('span');
        if (span) { span.textContent = counts[chip.dataset.prFilter] ?? 0; }
    });

    const filtered = activePrFilter === 'all' ? prs : prs.filter(matchesPrFilter);
    list.classList.toggle('pr-list--by-card', prGroupBy === 'card' && !(isMergedTab && activeMergedSub === 'search'));

    if (isMergedTab && activeMergedSub === 'search' && mergedSearchPrs !== null) {
        renderSearchTable(list, filtered);
        return;
    }

    if (filtered.length === 0) {
        const mergedEmptyMsg = activeMergedSub === 'today' ? 'No pull requests merged today.' :
            activeMergedSub === 'yesterday' ? 'No pull requests merged yesterday.' :
            mergedSearchPrs === null ? 'Set filters and press Search.' :
            'No pull requests found.';
        const msg = isMergedTab ? mergedEmptyMsg :
            isDependabotTab ? 'Ingen åpne Dependabot-PRer 🎉' :
                activePrFilter === 'all' ? 'No open pull requests.' : 'No pull requests match this filter.';
        list.innerHTML = `<p class="empty-state">${msg}</p>`;
        return;
    }

    const sortKey = (pr) => isMergedTab ? String(pr.mergedAt) : String(pr.updatedAt);
    const config = loadConfig();
    const teamNamespaces = (config.teams || []).map((t) => t.namespace).filter(Boolean);
    const multiTeam = teamNamespaces.length > 1;

    // Build ordered list of HTML strings tagged with a key (repo/number) for diffing
    const orderedItems = []; // { key: string, html: string } | { heading: string }

    const addPrItem = (pr) => orderedItems.push({ key: `${pr.repository}/${pr.number}`, html: renderPrCard(pr, isMergedTab, isDependabotTab) });

    if (prGroupBy === 'card') {
        const groups = new Map();
        const noCard = [];
        filtered.forEach((pr) => {
            const card = getTrelloCardFromBranch(pr.headRefName);
            if (!card) { noCard.push(pr); return; }
            if (!groups.has(card.id)) { groups.set(card.id, { card, prs: [] }); }
            groups.get(card.id).prs.push(pr);
        });
        const newest = (prs) => prs.map(sortKey).sort().pop();
        const ordered = [...groups.values()].sort((a, b) => newest(b.prs).localeCompare(newest(a.prs)));
        if (noCard.length) { ordered.push({ card: null, prs: noCard }); }
        for (const { card, prs: groupPrs } of ordered) {
            const sortedGroup = [...groupPrs].sort((a, b) => sortKey(b).localeCompare(sortKey(a)));
            orderedItems.push({ headerHtml: renderCardGroupHeader(card, sortedGroup, isMergedTab), headingKey: `card:${card?.id || 'none'}` });
            sortedGroup.forEach((pr, i) => orderedItems.push({
                key: `${pr.repository}/${pr.number}`,
                html: renderPrCard(pr, isMergedTab, isDependabotTab, { variant: 'row', groupEnd: i === sortedGroup.length - 1 }),
            }));
        }
    } else if (prGroupBy === 'repo') {
        const repoNames = [...new Set(filtered.map((p) => p.repository))].sort();
        const groups = new Map(repoNames.map((r) => [r, []]));
        filtered.forEach((pr) => { groups.get(pr.repository)?.push(pr); });
        for (const [repo, groupPrs] of groups) {
            if (!groupPrs.length) { continue; }
            const sortedGroup = [...groupPrs].sort((a, b) => sortKey(b).localeCompare(sortKey(a)));
            const shortName = repo.split('/')[1] || repo;
            orderedItems.push({ heading: shortName });
            sortedGroup.forEach(addPrItem);
        }
    } else if (multiTeam) {
        const order = [...teamNamespaces, ...[...new Set(filtered.map((p) => p._teamNamespace).filter((ns) => ns && !teamNamespaces.includes(ns)))].sort()];
        const groups = new Map(order.map((ns) => [ns, []]));
        filtered.forEach((pr) => { const ns = pr._teamNamespace || ''; (groups.get(ns) || groups.set(ns, []).get(ns)).push(pr); });
        for (const [ns, groupPrs] of groups) {
            if (!groupPrs.length) { continue; }
            const sortedGroup = [...groupPrs].sort((a, b) => sortKey(b).localeCompare(sortKey(a)));
            orderedItems.push({ heading: ns });
            sortedGroup.forEach(addPrItem);
        }
    } else {
        const sorted = [...filtered].sort((a, b) => sortKey(b).localeCompare(sortKey(a)));
        sorted.forEach(addPrItem);
    }

    // In-place reconcile: update changed cards, keep unchanged DOM nodes intact (avoids blink)
    reconcilePrList(list, orderedItems);
    updateBulkBar();

    fillPrAvatars(list);
    if (config.azureOrg && config.azureProject && window._lastPipelineRuns) {
        for (const pr of filtered) {
            if (pr.checkStatus === 'failure') { injectPrPipelineErrors(pr, config); }
        }
    }
}

async function injectPrPipelineErrors(pr, config) {
    const runs = window._lastPipelineRuns;
    if (!runs) { return; }

    const matching = runs.filter((r) =>
        (r.sourceBranch === `PR #${pr.number}` || r.trigger === `PR #${pr.number}`) &&
        r.result === 'failed' && r.status === 'completed'
    ).sort((a, b) => new Date(b.startTime) - new Date(a.startTime));

    if (!matching.length) { return; }
    const run = matching[0];

    const card = document.querySelector(`.pr-card[data-url="${CSS.escape(pr.url)}"]`);
    if (!card) { return; }

    const result = await window.kubeDashboard.fetchFailedStep({
        org: config.azureOrg,
        project: config.azureProject,
        buildId: run.id,
    });
    if (!result?.stepName) { return; }

    const freshCard = document.querySelector(`.pr-card[data-url="${CSS.escape(pr.url)}"]`);
    if (!freshCard) { return; }

    const cardBody = freshCard.querySelector('.pr-card-body') || freshCard;
    const metaRow = cardBody.querySelector('.pr-meta-row');
    const isRow = freshCard.classList.contains('pr-card--row');
    if (metaRow && !isRow && !cardBody.querySelector('.pr-pipeline-failed-step')) {
        const el = document.createElement('span');
        el.className = 'pipeline-failed-step pr-pipeline-failed-step';
        el.textContent = `Pipeline: ${run.name} · Failed at: ${result.stepName}`;
        metaRow.insertAdjacentElement('afterend', el);
    }

    if (!result.logUrl) { return; }
    const errors = await window.kubeDashboard.fetchLogErrors({
        org: config.azureOrg,
        logUrl: result.logUrl,
    });
    if (!errors.length) { return; }

    const finalCard = document.querySelector(`.pr-card[data-url="${CSS.escape(pr.url)}"]`);
    if (!finalCard || finalCard.querySelector('.pipeline-errors')) { return; }

    const errDiv = document.createElement('details');
    errDiv.className = 'pipeline-errors';
    errDiv.dataset.errors = JSON.stringify(errors);
    const failedAt = finalCard.classList.contains('pr-card--row') && result.stepName ? `Failed at ${escapeHtml(result.stepName)} · ` : '';
    errDiv.innerHTML = `<summary class="pipeline-errors-summary">${failedAt}${errors.length} error${errors.length !== 1 ? 's' : ''}<button class="copy-errors-btn" title="Copy errors to clipboard">Copy</button></summary>`
        + errors.map((e) => `<div class="pipeline-error-line">${escapeHtml(e)}</div>`).join('');
    (finalCard.querySelector('.pr-card-body') || finalCard).appendChild(errDiv);
}

function fillPrAvatars(root) {
    for (const el of root.querySelectorAll('.pr-avatar--placeholder[data-login]')) {
        const login = el.dataset.login;
        fetchAvatar(login).then((url) => {
            if (!url) { return; }
            const img = document.createElement('img');
            img.className = 'pr-avatar';
            img.src = url;
            img.alt = login;
            img.onerror = () => { img.style.display = 'none'; };
            el.replaceWith(img);
        });
    }
}

function renderCardGroupHeader(card, prs, isMerged, { name = null, badgesHtml = '', meta = null, endHtml = '' } = {}) {
    const title = name || (card ? card.slug.replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()) : 'No Trello card');
    const repoCount = new Set(prs.map((p) => p.repository)).size;
    const counts = [`${prs.length} PR${prs.length !== 1 ? 's' : ''}`];
    if (repoCount > 1) { counts.push(`${repoCount} repos`); }
    const chips = [];
    if (!isMerged) {
        const failing = prs.filter((p) => p.checkStatus === 'failure').length;
        const drafts = prs.filter((p) => p.isDraft).length;
        const approved = prs.filter((p) => p.reviewDecision === 'APPROVED' && !p.isDraft).length;
        if (failing) { chips.push(`<span class="pr-group-chip is-failure">${failing} failing</span>`); }
        if (approved) { chips.push(`<span class="pr-group-chip is-success">${approved} approved</span>`); }
        if (drafts) { chips.push(`<span class="pr-group-chip">${drafts} draft${drafts !== 1 ? 's' : ''}</span>`); }
    }
    const titleHtml = card
        ? `<span class="pr-group-title" data-url="${escapeHtml(card.url)}" title="Open the Trello card">${escapeHtml(title)}<span class="pr-group-title-icon">↗</span></span>`
        : `<span class="pr-group-title is-muted">${escapeHtml(title)}</span>`;
    return `<div class="pr-group-header${card ? '' : ' pr-group-header--none'}">
        ${titleHtml}${badgesHtml}
        <span class="pr-group-meta">${escapeHtml(meta ?? counts.join(' · '))}</span>
        ${chips.length || endHtml ? `<span class="pr-group-chips">${chips.join('')}${endHtml}</span>` : ''}
    </div>`;
}

const COPILOT_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M7.998 15.035c-4.562 0-7.873-2.914-7.998-3.749V9.338c.085-.628.677-1.686 1.588-2.065.013-.07.024-.143.036-.218.029-.183.06-.384.126-.612-.201-.508-.254-1.084-.254-1.656 0-.87.128-1.769.693-2.484.579-.733 1.494-1.124 2.724-1.261 1.206-.134 2.262.034 2.944.765.05.053.096.108.139.165.044-.057.094-.112.143-.165.682-.731 1.738-.899 2.944-.765 1.23.137 2.145.528 2.724 1.261.566.715.693 1.614.693 2.484 0 .572-.053 1.148-.254 1.656.066.228.098.429.126.612.012.076.024.148.037.218.924.385 1.522 1.471 1.591 2.095v1.872c0 .766-3.351 3.795-8.002 3.795Zm0-1.485c2.28 0 4.584-1.11 5.002-1.433V7.862l-.023-.116c-.49.21-1.075.291-1.727.291-1.146 0-2.059-.327-2.71-.991A3.222 3.222 0 0 1 8 6.303a3.24 3.24 0 0 1-.544.743c-.65.664-1.563.991-2.71.991-.652 0-1.236-.081-1.727-.291l-.023.116v4.255c.419.323 2.722 1.433 5.002 1.433ZM6.762 2.83c-.193-.206-.637-.413-1.682-.297-1.019.113-1.479.404-1.713.7-.247.312-.369.789-.369 1.554 0 .793.129 1.171.308 1.371.162.181.519.379 1.442.379.853 0 1.339-.235 1.638-.54.315-.322.527-.827.617-1.553.117-.935-.037-1.395-.241-1.614Zm4.155-.297c-1.044-.116-1.488.091-1.681.297-.204.219-.359.679-.242 1.614.091.726.303 1.231.618 1.553.299.305.784.54 1.638.54.922 0 1.28-.198 1.442-.379.179-.2.308-.578.308-1.371 0-.765-.123-1.242-.37-1.554-.233-.296-.693-.587-1.713-.7Z"/><path d="M6.25 9.037a.75.75 0 0 1 .75.75v1.501a.75.75 0 0 1-1.5 0V9.787a.75.75 0 0 1 .75-.75Zm4.25.75v1.501a.75.75 0 0 1-1.5 0V9.787a.75.75 0 0 1 1.5 0Z"/></svg>';

function renderCopilotPill(pr) {
    const open = pr.copilotOpenThreads || 0;
    const rec = pr.copilotRecommendation;
    if (!open && !rec) { return ''; }
    const title = ['Copilot', rec?.label, open ? `${open} open comment${open !== 1 ? 's' : ''}` : null].filter(Boolean).join(' · ');
    return `<span class="copilot-pill${rec ? ` copilot-pill--${escapeHtml(rec.level)}` : ''}" title="${escapeHtml(title)}">${COPILOT_SVG}${rec ? `<span class="copilot-light"></span><span>${escapeHtml(rec.label)}</span>` : ''}${open > (rec ? 0 : 1) ? `<span class="copilot-count">${open}</span>` : ''}</span>`;
}

function renderPrCard(pr, isMerged = false, showCheckbox = false, { variant = 'card', groupEnd = false } = {}) {
    const isRow = variant === 'row';
    const reviewLabel = isMerged ? 'Merged' : getPrReviewLabel(pr);
    const reviewClass = isMerged ? 'is-merged' : getPrReviewClass(pr);
    const checkClass = { success: 'is-success', failure: 'is-failure', pending: 'is-pending', none: 'is-none' }[pr.checkStatus] || 'is-none';
    const dateLabel = isMerged ? `Merged ${formatRelativeTime(pr.mergedAt)}` : `Updated ${formatRelativeTime(pr.updatedAt)}`;
    const ageDetails = isMerged ? null : getPrAgeDetails(pr.createdAt);

    const pipelineStatus = getPipelineStatusForPr(pr);
    const deploymentStatus = isMerged ? getDeploymentStatusForPr(pr) : null;
    const repoShortName = pr.repository?.split('/')?.[1] || pr.repository;
    const qaDeployment = !isMerged && pr.headRefName
        ? (qaDeploymentsByBranch.get(`${repoShortName}/${pr.headRefName}`) || qaDeploymentsByBranch.get(pr.headRefName))
        : null;
    const testDeployment = !isMerged && pr.headRefName
        ? (testDeploymentsByBranch.get(`${repoShortName}/${pr.headRefName}`) || testDeploymentsByBranch.get(pr.headRefName))
        : null;
    const pipelineLink = pipelineStatus?.url && !isRow
        ? `<span class="datadog-link pr-pipeline-link" data-url="${escapeHtml(pipelineStatus.url)}">Pipeline ↗</span>`
        : '';
    const checkPillLink = isRow && pipelineStatus?.url
        ? ` pr-pipeline-link" data-url="${escapeHtml(pipelineStatus.url)}" title="Open pipeline`
        : '';

    const prKey = `${pr.repository}/${pr.number}`;
    const isApproved = approvedPrKeys.has(prKey) || pr.reviewDecision === 'APPROVED';
    const showActions = !isMerged && isDependabotPr(pr) && (pr.checkStatus === 'success' || pr.checkStatus === 'none');
    const closeBtn = !isMerged && isDependabotPr(pr) ? `<button class="pr-action-btn pr-action-btn--muted pr-regenerate-btn" title="Close PR so dependabot recreates it with the latest version">Close</button>` : '';
    const justMerged = justMergedPrKeys.has(prKey);
    const actionsHtml = justMerged ? `
        <div class="pr-actions-row"><span class="pr-action-done">Merged ✓</span></div>` : showActions ? `
        <div class="pr-actions-row" data-pr-number="${pr.number}" data-pr-repo="${escapeHtml(pr.repository)}">
            ${!isApproved ? `<button class="pr-action-btn pr-approve-btn">Approve</button>${closeBtn}` : `
            <select class="pr-merge-method-select">
                <option value="squash" selected>Squash</option>
                <option value="merge">Merge</option>
                <option value="rebase">Rebase</option>
            </select>
            <button class="pr-action-btn pr-merge-btn">Merge</button>${closeBtn}`}
        </div>` : closeBtn ? `<div class="pr-actions-row pr-actions-row--regenerate" data-pr-number="${pr.number}" data-pr-repo="${escapeHtml(pr.repository)}">${closeBtn}</div>` : '';

    const login = pr.author?.login || 'unknown';
    const isBot = isDependabotPr(pr);
    const cachedAvatar = !isBot ? avatarCache.get(login) : null;
    const avatarHtml = `
        <div class="pr-avatar-col">
            ${isBot
                ? `<div class="pr-avatar pr-avatar--bot">${BOT_AVATAR_SVG}</div>`
                : cachedAvatar
                    ? `<img class="pr-avatar" src="${escapeHtml(cachedAvatar)}" alt="${escapeHtml(login)}" onerror="this.style.display='none'" />`
                    : `<div class="pr-avatar pr-avatar--placeholder" data-login="${escapeHtml(login)}"></div>`}
            <span class="pr-avatar-name" title="${escapeHtml(isBot ? 'dependabot' : login)}">${escapeHtml(isBot ? 'dependabot' : login)}</span>
        </div>`;
    const checkboxHtml = showCheckbox ? `<label class="pr-select-col" onclick="event.stopPropagation()"><input type="checkbox" class="pr-select-cb" data-pr-key="${escapeHtml(prKey)}" data-pr-repo="${escapeHtml(pr.repository)}" data-pr-number="${pr.number}" data-pr-approved="${isApproved ? '1' : ''}"></label>` : '';

    return `
    <div class="pr-card deployment-card pr-card--with-avatar${isRow ? ' pr-card--row' : ''}${isRow && groupEnd ? ' pr-card--group-end' : ''}${justMerged ? ' is-just-merged' : ''}" data-url="${escapeHtml(pr.url)}">
        ${checkboxHtml}${avatarHtml}
        <div class="pr-card-body">
        <div class="deployment-card-top">
            <div class="deployment-name-row">
                <span class="eyebrow-inline">${escapeHtml(pr.repository)}</span>
                <h3>${escapeHtml(pr.title)}</h3>
            </div>
            <div class="deployment-pill-row">
                ${renderBulkStatusPill(prKey)}${pipelineLink}
                <span class="check-pill ${checkClass}${checkPillLink}">${escapeHtml(pr.checkStatusLabel || 'No checks')}</span>
                <span class="status-pill ${reviewClass}">${escapeHtml(reviewLabel)}</span>
            </div>
        </div>
        <div class="pr-meta-row">
            <span class="pr-meta">${isRow ? `<span class="pr-meta-repo">${escapeHtml(repoShortName)}</span> #${pr.number} · ${escapeHtml(login)} · ${escapeHtml(dateLabel.toLowerCase())}` : `#${pr.number} · ${escapeHtml(dateLabel)}`}</span>
            ${ageDetails ? `<span class="age-pill ${ageDetails.cssClass}">${escapeHtml(ageDetails.label)}</span>` : ''}
            ${pr.headRefOid ? `<span class="branch-pill pr-comments-pill" data-pr-key="${escapeHtml(pr.repository + '/' + pr.number)}" style="cursor:pointer">${pr.commentActivityCount > 0 ? `${pr.commentActivityCount} comment${pr.commentActivityCount !== 1 ? 's' : ''}` : 'Description'}</span>` : ''}
            ${isDependabotPr(pr) ? analyzeDependabotPr(pr).map((w) => `<span class="dep-warn-pill dep-warn-pill--${w.level}">${escapeHtml(w.label)}</span>`).join('') : ''}
            ${pr.hasSmoketests ? `<span class="dep-warn-pill dep-warn-pill--smoketests">smoketests</span>` : ''}
            ${isMerged ? '' : renderCopilotPill(pr)}
        </div>
        ${(pipelineStatus && isMerged) || deploymentStatus || qaDeployment || testDeployment ? `
        <div class="pr-infra-row">
            ${pipelineStatus && isMerged ? `<span class="pr-infra-item"><span class="pr-infra-label">Pipeline</span><span class="status-pill ${pipelineStatus.cls}">${escapeHtml(pipelineStatus.label.replace('Pipeline ', ''))}</span></span>` : ''}
            ${deploymentStatus ? `<span class="pr-infra-item"><span class="pr-infra-label">Deployment</span><span class="status-pill ${deploymentStatus.cls}">${escapeHtml(deploymentStatus.label.replace('Deployed · ', ''))}</span></span>` : ''}
            ${qaDeployment ? `<span class="status-pill pr-qa-link">Deployed in QA</span>` : ''}
            ${testDeployment ? `<span class="status-pill pr-test-link">Deployed in test</span>` : ''}
        </div>` : ''}
        ${actionsHtml}
        </div>
    </div>`;
}

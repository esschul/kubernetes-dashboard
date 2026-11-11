'use strict';
/* exported latestDeployments, renderGeneration, prCache, loadConfig, setLastUpdated, refresh, depHasTrello, matchesFilter, getCurrentEnvLabel */

const STORAGE_KEYS = {
    config: 'kube-dashboard:config',
    activeFilter: 'kube-dashboard:filter',
    sidebarCollapsed: 'kube-dashboard:sidebar-collapsed',
    theme: 'kube-dashboard:theme',
};

// --- State ---
let activeFilter = readStoredJson(STORAGE_KEYS.activeFilter, 'all');
let refreshInProgress = false;
let latestDeployments = [];
const quickLogsDeploymentCache = new Map();
const prCache = new Map(); // key: `${depName}/${gitSha}` → pr object or null
let renderGeneration = 0;  // incremented on every render; guards stale async injections

function quickLogsCacheKey(context, namespace) {
    return `${context || '(current)'}::${namespace || '(all)'}`;
}

// --- Storage helpers ---
function readStoredJson(key, fallback) {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
    } catch {
        return fallback;
    }
}

function loadConfig() {
    const cfg = readStoredJson(STORAGE_KEYS.config, {});
    // Migration: old single-team config → teams array
    if (!cfg.teams) {
        cfg.teams = [{ namespace: cfg.namespace || '', githubTopic: cfg.githubTopic || '', azureTeam: cfg.azureTeam || cfg.namespace || '' }];
    }
    if (!cfg.watchedDeployments) { cfg.watchedDeployments = []; }
    // Computed shorthands for backwards-compat with existing call sites
    cfg.namespace = cfg.teams[0]?.namespace || '';
    cfg.githubTopic = cfg.teams[0]?.githubTopic || '';
    cfg.azureTeam = cfg.teams[0]?.azureTeam || cfg.teams[0]?.namespace || '';
    return cfg;
}

function saveConfig(config) {
    localStorage.setItem(STORAGE_KEYS.config, JSON.stringify(config));
}

// --- Theme ---
function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    document.getElementById('themeToggle').textContent = theme === 'dark' ? '☀' : '☾';
}

const storedTheme = localStorage.getItem(STORAGE_KEYS.theme) || 'light';
applyTheme(storedTheme);

function showToast(message, type = 'success') {
    let toast = document.getElementById('appToast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = 'appToast';
        toast.className = 'app-toast';
        document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.className = `app-toast is-visible is-${type}`;
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => {
        toast.classList.remove('is-visible');
    }, type === 'error' ? 8000 : 2200);
}

window.kubeDashboard.onScreenshotCopied?.(() => {
    showToast('Screenshot copied to clipboard');
});

window.kubeDashboard.onScreenshotFailed?.((message) => {
    showToast(message || 'Could not copy screenshot', 'error');
});

document.getElementById('themeToggle').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    localStorage.setItem(STORAGE_KEYS.theme, next);
    applyTheme(next);
});

// --- Sidebar collapse ---
const appShell = document.getElementById('appShell');
const sidebarToggle = document.getElementById('sidebarToggle');

if (readStoredJson(STORAGE_KEYS.sidebarCollapsed, false)) {
    appShell.classList.add('is-sidebar-collapsed');
    sidebarToggle.textContent = '›';
}

sidebarToggle.addEventListener('click', () => {
    const collapsed = appShell.classList.toggle('is-sidebar-collapsed');
    sidebarToggle.textContent = collapsed ? '›' : '‹';
    localStorage.setItem(STORAGE_KEYS.sidebarCollapsed, JSON.stringify(collapsed));
});

// Compact mode when window is short
new ResizeObserver(([entry]) => {
    appShell.classList.toggle('is-compact', entry.contentRect.height < 900);
}).observe(appShell);

// --- Navigation ---
document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
        switchView(btn.dataset.view);
    });
});

function switchView(view) {
    document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
        btn.classList.toggle('is-active', btn.dataset.view === view);
    });
    document.querySelectorAll('.view').forEach((el) => {
        el.classList.toggle('hidden', el.id !== `${view}View`);
    });
    if (view === 'settings') {
        populateSettingsForm();
        loadClusterSettingsIfEmpty();
    }
    if (view === 'deployments' && !latestDeployments.length) {
        refresh();
    }
    if (view === 'pipelines' && !window._lastPipelineRuns) {
        refreshPipelines();
    }
    if (view === 'pull-requests' && !latestPrData) {
        refreshPullRequests();
    }
    if (view === 'feed') {
        initFeedDateRange();
        refreshFeed();
    }
    if (view === 'trello' && typeof refreshTrello !== 'undefined') {
        if (!window._trelloLoaded) {
            window._trelloLoaded = true;
            refreshTrello();
        } else {
            refreshTrelloIfStale();
        }
    }
}

// --- Filter bar ---
document.querySelectorAll('.filter-chip[data-filter]').forEach((chip) => {
    chip.addEventListener('click', () => {
        activeFilter = chip.dataset.filter;
        localStorage.setItem(STORAGE_KEYS.activeFilter, JSON.stringify(activeFilter));
        document.querySelectorAll('.filter-chip[data-filter]').forEach((c) => {
            c.classList.toggle('is-active', c.dataset.filter === activeFilter);
        });
        renderDeploymentList(latestDeployments);
    });
});

// Restore active filter chip
document.querySelectorAll('.filter-chip[data-filter]').forEach((c) => {
    c.classList.toggle('is-active', c.dataset.filter === activeFilter);
});

// --- Settings form ---

let cachedNamespaceList = [];

function buildTeamRow(team = {}, namespaces = []) {
    const div = document.createElement('div');
    div.className = 'settings-team-row';
    const nsSel = document.createElement('select');
    nsSel.className = 'team-namespace-sel';
    nsSel.appendChild(new Option('(select)', ''));
    namespaces.forEach((ns) => nsSel.appendChild(new Option(ns, ns)));
    nsSel.value = team.namespace || '';
    const topicIn = document.createElement('input');
    topicIn.type = 'text';
    topicIn.className = 'team-topic-in';
    topicIn.placeholder = team.namespace || 'same as namespace';
    topicIn.value = team.githubTopic || '';
    const azureIn = document.createElement('input');
    azureIn.type = 'text';
    azureIn.className = 'team-azure-in';
    azureIn.placeholder = team.namespace || 'same as namespace';
    azureIn.value = team.azureTeam || '';
    nsSel.addEventListener('change', () => {
        if (!topicIn.value) { topicIn.placeholder = nsSel.value || 'same as namespace'; }
        if (!azureIn.value) { azureIn.placeholder = nsSel.value || 'same as namespace'; }
        updateSaveButtonState();
    });
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'settings-row-remove-btn';
    removeBtn.title = 'Remove';
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', () => { div.remove(); updateSaveButtonState(); });
    div.appendChild(nsSel);
    div.appendChild(topicIn);
    div.appendChild(azureIn);
    div.appendChild(removeBtn);
    [topicIn, azureIn].forEach((el) => el.addEventListener('input', updateSaveButtonState));
    return div;
}

async function populateDepSelect(depSel, namespace, savedValue) {
    depSel.innerHTML = '';
    depSel.appendChild(new Option('(select)', ''));
    if (!namespace) { return; }
    depSel.appendChild(new Option('Loading…', ''));
    depSel.disabled = true;
    try {
        const config = loadConfig();
        const deps = await window.kubeDashboard.fetchDeployments({ ...config, namespace });
        depSel.innerHTML = '';
        depSel.appendChild(new Option('(select)', ''));
        deps.sort((a, b) => a.name.localeCompare(b.name)).forEach((d) => depSel.appendChild(new Option(d.name, d.name)));
        if (savedValue) {
            if (![...depSel.options].some((o) => o.value === savedValue)) {
                depSel.appendChild(new Option(savedValue, savedValue));
            }
            depSel.value = savedValue;
        }
    } catch {
        depSel.innerHTML = '';
        depSel.appendChild(new Option('(select)', ''));
        if (savedValue) {
            depSel.appendChild(new Option(savedValue, savedValue));
            depSel.value = savedValue;
        }
    } finally {
        depSel.disabled = false;
        updateSaveButtonState();
    }
}

function buildDepRow(dep = {}, namespaces = []) {
    const div = document.createElement('div');
    div.className = 'settings-dep-row';
    const nsSel = document.createElement('select');
    nsSel.className = 'dep-namespace-sel';
    nsSel.appendChild(new Option('(select)', ''));
    namespaces.forEach((ns) => nsSel.appendChild(new Option(ns, ns)));
    nsSel.value = dep.namespace || '';
    const depSel = document.createElement('select');
    depSel.className = 'dep-name-in';
    depSel.appendChild(new Option('(select)', ''));
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'settings-row-remove-btn';
    removeBtn.title = 'Remove';
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', () => { div.remove(); updateSaveButtonState(); });
    nsSel.addEventListener('change', () => {
        populateDepSelect(depSel, nsSel.value, '');
        updateSaveButtonState();
    });
    depSel.addEventListener('change', updateSaveButtonState);
    div.appendChild(nsSel);
    div.appendChild(depSel);
    div.appendChild(removeBtn);
    // Populate deployment list for pre-saved value
    if (dep.namespace) { populateDepSelect(depSel, dep.namespace, dep.deployment || ''); }
    return div;
}

function renderTeamsRows(teams, namespaces) {
    const container = document.getElementById('teamsRows');
    container.replaceChildren(...teams.map((t) => buildTeamRow(t, namespaces)));
}

function renderWatchedDepRows(deps, namespaces) {
    const container = document.getElementById('watchedDepRows');
    container.replaceChildren(...deps.map((d) => buildDepRow(d, namespaces)));
}

function readTeamsRows() {
    return [...document.querySelectorAll('#teamsRows .settings-team-row')].map((row) => ({
        namespace: row.querySelector('.team-namespace-sel')?.value || '',
        githubTopic: row.querySelector('.team-topic-in')?.value.trim() || '',
        azureTeam: row.querySelector('.team-azure-in')?.value.trim() || '',
    })).filter((t) => t.namespace);
}

function readWatchedDepRows() {
    return [...document.querySelectorAll('#watchedDepRows .settings-dep-row')].map((row) => ({
        namespace: row.querySelector('.dep-namespace-sel')?.value || '',
        deployment: row.querySelector('.dep-name-in')?.value.trim() || '',
    })).filter((d) => d.namespace && d.deployment);
}

function populateSettingsForm() {
    window.kubeDashboard.getBuildDate().then((date) => {
        const el = document.getElementById('buildDateLabel');
        if (el && date) { el.textContent = `Built ${new Date(date).toLocaleString()}`; }
    });
    const config = loadConfig();
    ensureSelectOption('contextInput', config.context || '');
    document.getElementById('githubOrgInput').value = config.githubOrg || '';
    document.getElementById('datadogSiteInput').value = config.datadogSite || '';
    document.getElementById('notificationsEnabledInput').checked = config.notificationsEnabled || false;
    document.getElementById('pipelineNotificationsEnabledInput').checked = config.pipelineNotificationsEnabled || false;
    document.getElementById('dependabotInactivityWarningInput').checked = config.dependabotInactivityWarning || false;
    document.getElementById('trelloBoardUrlInput').value = config.trelloBoardUrl || '';
    document.getElementById('azureOrgInput').value = config.azureOrg || '';
    document.getElementById('azureProjectInput').value = config.azureProject || '';
    document.getElementById('envProdInput').value = config.envContexts?.prod || '';
    document.getElementById('envQaInput').value = config.envContexts?.qa || '';
    document.getElementById('envTestInput').value = config.envContexts?.test || '';
    renderTeamsRows(config.teams || [], cachedNamespaceList);
    renderWatchedDepRows(config.watchedDeployments || [], cachedNamespaceList);
    updateSaveButtonState();
}

function readFormConfig() {
    const teams = readTeamsRows();
    return {
        context: document.getElementById('contextInput').value,
        teams,
        watchedDeployments: readWatchedDepRows(),
        githubOrg: document.getElementById('githubOrgInput').value.trim(),
        datadogSite: document.getElementById('datadogSiteInput').value.trim().replace(/\/$/, ''),
        notificationsEnabled: document.getElementById('notificationsEnabledInput').checked,
        pipelineNotificationsEnabled: document.getElementById('pipelineNotificationsEnabledInput').checked,
        dependabotInactivityWarning: document.getElementById('dependabotInactivityWarningInput').checked,
        trelloBoardUrl: document.getElementById('trelloBoardUrlInput').value.trim(),
        azureOrg: document.getElementById('azureOrgInput').value.trim(),
        azureProject: document.getElementById('azureProjectInput').value.trim(),
        envContexts: {
            prod: document.getElementById('envProdInput').value,
            qa: document.getElementById('envQaInput').value,
            test: document.getElementById('envTestInput').value,
        },
    };
}

function updateSaveButtonState() {
    const saved = loadConfig();
    const current = readFormConfig();
    // Compare only the fields we actually write (loadConfig adds computed shorthands we don't store)
    const normalize = (c) => ({
        context: c.context, teams: c.teams, watchedDeployments: c.watchedDeployments,
        githubOrg: c.githubOrg, datadogSite: c.datadogSite,
        notificationsEnabled: c.notificationsEnabled, pipelineNotificationsEnabled: c.pipelineNotificationsEnabled, dependabotInactivityWarning: c.dependabotInactivityWarning,
        trelloBoardUrl: c.trelloBoardUrl,
        azureOrg: c.azureOrg, azureProject: c.azureProject, envContexts: c.envContexts,
    });
    const isDirty = JSON.stringify(normalize(saved)) !== JSON.stringify(normalize(current));
    document.getElementById('saveSettings').classList.toggle('is-dirty', isDirty);
}

// Static settings inputs dirty-check
['contextInput', 'githubOrgInput', 'datadogSiteInput',
    'azureOrgInput', 'azureProjectInput', 'envProdInput', 'envQaInput', 'envTestInput',
    'notificationsEnabledInput', 'pipelineNotificationsEnabledInput', 'dependabotInactivityWarningInput', 'trelloBoardUrlInput',
].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', updateSaveButtonState);
    document.getElementById(id)?.addEventListener('input', updateSaveButtonState);
});

document.getElementById('addTeamBtn').addEventListener('click', () => {
    document.getElementById('teamsRows').appendChild(buildTeamRow({}, cachedNamespaceList));
    updateSaveButtonState();
});

document.getElementById('addWatchedDepBtn').addEventListener('click', () => {
    document.getElementById('watchedDepRows').appendChild(buildDepRow({}, cachedNamespaceList));
    updateSaveButtonState();
});

document.getElementById('contextInput').addEventListener('change', () => {
    loadNamespacesForSelectedContext().catch((err) => {
        setStatus(`Could not load namespaces: ${err?.message || String(err)}`);
    });
});

document.getElementById('reloadContextsBtn').addEventListener('click', async () => {
    await window.kubeDashboard.invalidateContextsCache();
    await loadClusterSettingsIfEmpty();
});

async function loadClusterSettingsIfEmpty() {
    const contextSelect = document.getElementById('contextInput');
    try {
        const currentValue = contextSelect.value;
        const contexts = await window.kubeDashboard.fetchContexts();
        const options = [new Option('(current context)', ''),
            ...contexts.map((ctx) => new Option(`${ctx.isCurrent ? '* ' : '  '}${ctx.name}`, ctx.name))];
        contextSelect.replaceChildren(...options);
        contextSelect.value = currentValue || '';

        // Populate env mapping selects — read saved values from config, not from the (empty) selects
        const savedConfig = loadConfig();
        const envMap = { envProdInput: savedConfig.envContexts?.prod, envQaInput: savedConfig.envContexts?.qa, envTestInput: savedConfig.envContexts?.test };
        for (const [id, savedValue] of Object.entries(envMap)) {
            const sel = document.getElementById(id);
            sel.replaceChildren(new Option('(none)', ''),
                ...contexts.map((ctx) => new Option(ctx.name, ctx.name)));
            sel.value = savedValue || '';
        }

        await loadNamespacesForSelectedContext();
    } catch (err) {
        setStatus(`Could not load kubectl settings: ${err?.message || String(err)}`);
    }
}

const ENV_COLOR_CLASS = { Prod: 'is-env-prod', QA: 'is-env-qa', Test: 'is-env-test' };

function renderEnvSwitcher(config) {
    const switcher = document.getElementById('envSwitcher');
    const envs = config?.envContexts || {};
    const buttons = Object.entries({ Prod: envs.prod, QA: envs.qa, Test: envs.test })
        .filter(([, ctx]) => ctx);

    if (buttons.length === 0) { switcher.innerHTML = ''; return; }

    switcher.innerHTML = buttons.map(([label, ctx]) => {
        const isActive = (config?.context || '') === ctx;
        const colorClass = ENV_COLOR_CLASS[label] || '';
        return `<button class="env-btn ${colorClass} ${isActive ? 'is-active' : ''}" data-context="${escapeHtml(ctx)}" data-env="${label.toLowerCase()}">${label}</button>`;
    }).join('');
}

function getCurrentEnvLabel(config) {
    const envs = config?.envContexts || {};
    const ctx = config?.context || '';
    if (ctx && ctx === envs.prod) { return 'prod'; }
    if (ctx && ctx === envs.qa) { return 'qa'; }
    if (ctx && ctx === envs.test) { return 'test'; }
    return null;
}

document.getElementById('envSwitcher').addEventListener('click', (e) => {
    const btn = e.target.closest('.env-btn');
    if (!btn) { return; }
    const config = loadConfig();
    config.context = btn.dataset.context;
    saveConfig(config);
    updateContextLabel(config);
    renderEnvSwitcher(config);
    clearAllLists();
    refreshAll();
});

// --- Quick logs opener ---
let quickLogsDeployments = [];
let quickLogsFiltered = [];
let quickLogsSelectedIndex = 0;
let quickLogsContext = '';
let quickLogsNamespace = '';
let quickLogsLoadingToken = 0;

function getQuickLogEnvironments(config) {
    const envs = config.envContexts || {};
    const entries = [
        ['Prod', envs.prod],
        ['QA', envs.qa],
        ['Test', envs.test],
    ].filter(([, ctx]) => ctx);
    const hasCurrent = entries.some(([, ctx]) => ctx === config.context);
    if (!hasCurrent && config.context) { entries.unshift(['Current', config.context]); }
    if (entries.length === 0 && config.context) { entries.push(['Current', config.context]); }
    return entries.map(([label, context]) => ({ label, context }));
}

function renderQuickLogsEnvs(config) {
    const envEl = document.getElementById('logsQuickEnv');
    const envs = getQuickLogEnvironments(config);
    envEl.innerHTML = envs.map(({ label, context }, index) => {
        const isActive = context === quickLogsContext;
        const colorClass = ENV_COLOR_CLASS[label] || '';
        const modKey = navigator.platform.toLowerCase().includes('mac') ? '⌘' : 'Ctrl+';
        const shortcut = index < 3 ? `${modKey}${index + 1}` : '';
        return `<div class="logs-quick-env-item">
            <button class="logs-quick-env-btn ${colorClass} ${isActive ? 'is-active' : ''}" data-context="${escapeHtml(context)}">${escapeHtml(label)}</button>
            ${shortcut ? `<span class="logs-quick-env-shortcut">${escapeHtml(shortcut)}</span>` : ''}
        </div>`;
    }).join('');
}

function getQuickLogsQuery() {
    return document.getElementById('logsQuickInput').value.trim().toLowerCase();
}

function renderQuickLogsResults() {
    const resultsEl = document.getElementById('logsQuickResults');
    const query = getQuickLogsQuery();
    quickLogsFiltered = quickLogsDeployments
        .filter((dep) => {
            const haystack = (dep.name || '').toLowerCase();
            return !query || haystack.includes(query);
        })
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));

    const visibleCount = Math.min(quickLogsFiltered.length, 40);
    if (quickLogsSelectedIndex >= visibleCount) { quickLogsSelectedIndex = Math.max(0, visibleCount - 1); }
    if (quickLogsSelectedIndex < 0) { quickLogsSelectedIndex = 0; }

    if (quickLogsFiltered.length === 0) {
        resultsEl.innerHTML = '<div class="logs-quick-empty">No deployments found.</div>';
        return;
    }

    resultsEl.innerHTML = quickLogsFiltered.slice(0, 40).map((dep, idx) => {
        const pods = dep.pods?.length || 0;
        const selected = idx === quickLogsSelectedIndex;
        return `<button class="logs-quick-result ${selected ? 'is-selected' : ''}" data-index="${idx}">
            <span class="logs-quick-name">${escapeHtml(dep.name)}</span>
            <span class="logs-quick-meta">${escapeHtml(dep.namespace || '')} · ${escapeHtml(dep.status || '')} · ${pods} pod${pods === 1 ? '' : 's'}</span>
        </button>`;
    }).join('');
}

async function loadQuickLogsDeployments(context) {
    const token = ++quickLogsLoadingToken;
    const statusEl = document.getElementById('logsQuickStatus');
    const config = loadConfig();
    quickLogsContext = context;
    renderQuickLogsEnvs(config);
    if (!context) {
        statusEl.textContent = 'No Kubernetes context configured.';
        quickLogsDeployments = [];
        renderQuickLogsResults();
        return;
    }
    const ns = quickLogsNamespace || config.namespace;
    const cacheKey = quickLogsCacheKey(context, ns);
    const cached = context === config.context && ns === config.namespace && latestDeployments.length > 0
        ? latestDeployments
        : quickLogsDeploymentCache.get(cacheKey);
    if (cached?.length) {
        quickLogsDeployments = cached;
        quickLogsSelectedIndex = 0;
        statusEl.textContent = `${cached.length} deployment${cached.length === 1 ? '' : 's'}`;
        renderQuickLogsResults();
        return;
    }

    statusEl.textContent = 'Loading deployments…';
    quickLogsDeployments = [];
    renderQuickLogsResults();

    try {
        if (context === config.context && ns === config.namespace && latestDeployments.length > 0) {
            quickLogsDeployments = latestDeployments;
        } else {
            quickLogsDeployments = await window.kubeDashboard.fetchDeployments({ ...config, context, namespace: ns });
        }
        if (token !== quickLogsLoadingToken) { return; }
        quickLogsDeploymentCache.set(cacheKey, quickLogsDeployments);
        statusEl.textContent = `${quickLogsDeployments.length} deployment${quickLogsDeployments.length === 1 ? '' : 's'}`;
    } catch (err) {
        if (token !== quickLogsLoadingToken) { return; }
        statusEl.textContent = err?.message || 'Could not load deployments.';
        quickLogsDeployments = [];
    }
    quickLogsSelectedIndex = 0;
    renderQuickLogsResults();
}

function openQuickSelectedLogs() {
    const dep = quickLogsFiltered.length === 1 ? quickLogsFiltered[0] : quickLogsFiltered[quickLogsSelectedIndex];
    if (!dep) { return; }
    const config = loadConfig();
    const pods = dep.pods?.map((p) => p.name).filter(Boolean) || [];
    const podObjects = dep.pods || [];
    const matchLabels = dep.labels || {};
    const selector = Object.entries(matchLabels).map(([k, v]) => `${k}=${v}`).join(',') || null;
    const latestRollout = dep.rollouts?.[0];
    const deployMeta = { branch: latestRollout?.branch || null, imageTag: latestRollout?.imageTag || null, gitSha: dep.gitSha || null };
    document.getElementById('logsQuickOpenModal').close();
    openLogsModal({
        depName: dep.name,
        pods,
        podObjects,
        context: quickLogsContext || config.context,
        namespace: dep.namespace || config.namespace,
        selector,
        deployMeta,
        initialMode: 'live',
    });
}

async function populateQuickLogsNamespaces(config) {
    const nsSelect = document.getElementById('logsQuickNs');
    if (!nsSelect) { return; }
    nsSelect.innerHTML = '<option value="">Loading…</option>';
    try {
        const namespaces = await window.kubeDashboard.fetchNamespaces({ ...config, context: quickLogsContext });
        const current = quickLogsNamespace || config.namespace || '';
        nsSelect.innerHTML = namespaces.map((ns) =>
            `<option value="${escapeHtml(ns)}" ${ns === current ? 'selected' : ''}>${escapeHtml(ns)}</option>`
        ).join('');
        if (!quickLogsNamespace) { quickLogsNamespace = nsSelect.value; }
    } catch {
        nsSelect.innerHTML = `<option value="${escapeHtml(config.namespace || '')}">${escapeHtml(config.namespace || 'unknown')}</option>`;
    }
}

function openQuickLogsModal() {
    const modal = document.getElementById('logsQuickOpenModal');
    const input = document.getElementById('logsQuickInput');
    const config = loadConfig();
    const envs = getQuickLogEnvironments(config);
    quickLogsContext = config.context || envs[0]?.context || '';
    quickLogsNamespace = config.namespace || '';
    quickLogsSelectedIndex = 0;
    input.value = '';
    renderQuickLogsEnvs(config);
    if (!modal.open) { modal.showModal(); }
    input.focus();
    populateQuickLogsNamespaces(config);
    loadQuickLogsDeployments(quickLogsContext);
}

function switchQuickLogsEnvironmentByIndex(index) {
    const modal = document.getElementById('logsQuickOpenModal');
    if (!modal?.open) { return false; }
    const env = getQuickLogEnvironments(loadConfig())[index];
    if (!env?.context || env.context === quickLogsContext) { return false; }
    loadQuickLogsDeployments(env.context);
    document.getElementById('logsQuickInput').focus();
    return true;
}

window.kubeDashboard.onQuickOpenLogs?.(() => {
    openQuickLogsModal();
});

document.getElementById('logsQuickCloseBtn')?.addEventListener('click', () => {
    document.getElementById('logsQuickOpenModal').close();
});

document.getElementById('logsQuickOpenModal')?.addEventListener('click', (e) => {
    if (e.target === document.getElementById('logsQuickOpenModal')) { e.target.close(); }
});

document.getElementById('logsQuickEnv')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.logs-quick-env-btn[data-context]');
    if (!btn) { return; }
    quickLogsNamespace = '';
    loadQuickLogsDeployments(btn.dataset.context);
    populateQuickLogsNamespaces(loadConfig());
    document.getElementById('logsQuickInput').focus();
});

document.getElementById('logsQuickNs')?.addEventListener('change', (e) => {
    quickLogsNamespace = e.target.value;
    loadQuickLogsDeployments(quickLogsContext);
});

document.getElementById('logsQuickInput')?.addEventListener('input', () => {
    quickLogsSelectedIndex = 0;
    renderQuickLogsResults();
});

document.getElementById('logsQuickInput')?.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && ['1', '2', '3'].includes(e.key)) {
        e.preventDefault();
        switchQuickLogsEnvironmentByIndex(Number(e.key) - 1);
        return;
    }
    if (e.key === 'ArrowDown') {
        e.preventDefault();
        quickLogsSelectedIndex = Math.min(quickLogsSelectedIndex + 1, Math.min(quickLogsFiltered.length, 40) - 1);
        renderQuickLogsResults();
    } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        quickLogsSelectedIndex = Math.max(quickLogsSelectedIndex - 1, 0);
        renderQuickLogsResults();
    } else if (e.key === 'Enter') {
        e.preventDefault();
        openQuickSelectedLogs();
    } else if (e.key === 'Escape') {
        document.getElementById('logsQuickOpenModal').close();
    }
});

document.getElementById('logsQuickOpenModal')?.addEventListener('keydown', (e) => {
    if (!(e.metaKey || e.ctrlKey) || !['1', '2', '3'].includes(e.key)) { return; }
    e.preventDefault();
    switchQuickLogsEnvironmentByIndex(Number(e.key) - 1);
});

document.getElementById('logsQuickResults')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.logs-quick-result[data-index]');
    if (!btn) { return; }
    quickLogsSelectedIndex = Number(btn.dataset.index) || 0;
    openQuickSelectedLogs();
});

function clearAllLists() {
    latestDeployments = [];
    quickLogsDeploymentCache.clear();
    window._lastPipelineRuns = null;
    latestPrData = null;
    refreshInProgress = false;
    pipelinesRefreshInProgress = false;
    prRefreshInProgress = false;
    document.getElementById('deploymentList').innerHTML = '';
    document.getElementById('pipelineList').innerHTML = '';
    document.getElementById('prList').innerHTML = '';
}

async function loadNamespacesForSelectedContext() {
    const context = document.getElementById('contextInput').value;
    const hint = document.getElementById('nsLoadHint');
    // Seed with any namespaces already configured so dropdowns are never blank
    const savedConfig = loadConfig();
    const alreadyKnown = [
        ...(savedConfig.teams || []).map((t) => t.namespace),
        ...(savedConfig.watchedDeployments || []).map((d) => d.namespace),
    ].filter(Boolean);
    try {
        const namespaces = await window.kubeDashboard.fetchNamespaces({ context });
        cachedNamespaceList = namespaces;
        if (hint) { hint.textContent = ''; hint.style.display = 'none'; }
        renderTeamsRows(savedConfig.teams || [], namespaces);
        renderWatchedDepRows(savedConfig.watchedDeployments || [], namespaces);
    } catch {
        // Could not reach the cluster — keep existing rows but ensure saved values appear
        const fallback = [...new Set([...cachedNamespaceList, ...alreadyKnown])];
        if (fallback.length) {
            const savedTeams = readTeamsRows().length ? readTeamsRows() : (savedConfig.teams || []);
            const savedDeps = readWatchedDepRows().length ? readWatchedDepRows() : (savedConfig.watchedDeployments || []);
            renderTeamsRows(savedTeams, fallback);
            renderWatchedDepRows(savedDeps, fallback);
        }
        if (hint) { hint.textContent = 'Could not load namespaces — are you on VPN?'; hint.style.display = ''; }
    }
}


function ensureSelectOption(id, value) {
    const select = document.getElementById(id);
    if (!value) {
        select.value = '';
        return;
    }
    if (![...select.options].some((option) => option.value === value)) {
        select.appendChild(new Option(value, value));
    }
    select.value = value;
}

document.getElementById('saveSettings').addEventListener('click', () => {
    const raw = readFormConfig();
    // Derive compat shorthands so rest of handler works the same
    const config = { ...raw, namespace: raw.teams[0]?.namespace || '', githubTopic: raw.teams[0]?.githubTopic || '', azureTeam: raw.teams[0]?.azureTeam || raw.teams[0]?.namespace || '' };
    const oldConfig = loadConfig();
    if ((config.notificationsEnabled && !oldConfig.notificationsEnabled) ||
        (config.pipelineNotificationsEnabled && !oldConfig.pipelineNotificationsEnabled)) {
        window.kubeDashboard.requestNotificationPermission();
    }
    const oldTrelloUrl = oldConfig.trelloBoardUrl;
    saveConfig(config);
    updateSaveButtonState();
    updateContextLabel(config);
    updatePipelinesNavVisibility(config);
    if (config.trelloBoardUrl !== oldTrelloUrl) {
        window._trelloLoaded = false;
        if (typeof window.updateTrelloNavVisibility === 'function') window.updateTrelloNavVisibility();
    }
    renderEnvSwitcher(config);
    if (!config.namespace) {
        setStatus('Set at least one team in Settings before refreshing deployments.');
        return;
    }
    if (config.namespace !== oldConfig.namespace) {
        clearAllLists();
    }
    switchView('deployments');
    refreshAll();
});

function updatePipelinesNavVisibility(config) {
    const hasPipelines = !!(config.azureOrg && config.azureProject);
    const btn = document.querySelector('.nav-item[data-view="pipelines"]');
    if (btn) { btn.style.display = hasPipelines ? '' : 'none'; }
    if (!hasPipelines) {
        const feedPipelineChip = document.querySelector('[data-feed-type="pipeline"]');
        if (feedPipelineChip) { feedPipelineChip.style.display = 'none'; }
    }
}

function updateContextLabel(config) {
    const label = document.getElementById('contextLabel');
    label.textContent = (config.namespace || 'Kubernetes').toUpperCase();
}

// --- Refresh logic ---
function setLastUpdated() {
    const el = document.getElementById('updatedLabel');
    if (el) { el.textContent = `Updated ${new Date().toLocaleTimeString()}`; }
}

function setRefreshSpinning(spinning) {
    document.getElementById('refreshAllButton')?.classList.toggle('is-spinning', spinning);
}

function refreshAll() {
    setRefreshSpinning(true);
    window.kubeDashboard.clearPrCache?.();
    Promise.allSettled([refresh(), refreshPipelines(), refreshPullRequests(true)])
        .then(() => setRefreshSpinning(false));
}

document.getElementById('refreshAllButton').addEventListener('click', refreshAll);


async function refresh() {
    if (refreshInProgress) { return; }
    const config = loadConfig();
    if (!config.namespace) {
        latestDeployments = [];
        renderDeploymentList([]);
        updateCounts([]);
        setStatus('Set at least one team in Settings before refreshing deployments.');
        switchView('settings');
        return;
    }

    refreshInProgress = true;
    setStatus('Refreshing…');

    try {
        // Fetch all team namespaces in parallel
        const teamNamespaces = [...new Set((config.teams || []).map((t) => t.namespace).filter(Boolean))];
        const teamResults = await Promise.allSettled(
            teamNamespaces.map((ns) => window.kubeDashboard.fetchDeployments({ ...config, namespace: ns }))
        );
        const teamDeployments = teamResults
            .filter((r) => r.status === 'fulfilled')
            .flatMap((r) => r.value);
        teamNamespaces.forEach((ns, i) => {
            if (teamResults[i].status === 'fulfilled') {
                quickLogsDeploymentCache.set(quickLogsCacheKey(config.context, ns), teamResults[i].value);
            }
        });

        // If every namespace fetch failed, likely a VPN/connectivity issue
        if (teamNamespaces.length > 0 && teamResults.every((r) => r.status === 'rejected')) {
            const list = document.getElementById('deploymentList');
            list.innerHTML = '<div class="warn-panel">Could not reach the cluster — are you on VPN?</div>';
            setStatus('Refresh failed');
            setLastUpdated();
            return;
        }

        // Fetch watched deployments from namespaces not already covered by a team
        const watched = config.watchedDeployments || [];
        const watchedOnlyNamespaces = [...new Set(
            watched.map((d) => d.namespace).filter((ns) => ns && !teamNamespaces.includes(ns))
        )];
        let watchedDeps = [];
        if (watchedOnlyNamespaces.length > 0) {
            const results = await Promise.allSettled(
                watchedOnlyNamespaces.map((ns) => window.kubeDashboard.fetchDeployments({ ...config, namespace: ns }))
            );
            watchedDeps = results
                .filter((r) => r.status === 'fulfilled')
                .flatMap((r) => r.value)
                .filter((dep) => watched.some((w) => w.namespace === dep.namespace && w.deployment === dep.name));
        }

        const allDeployments = [...teamDeployments, ...watchedDeps];
        latestDeployments = allDeployments;
        renderDeploymentList(allDeployments);
        updateCounts(allDeployments);
        setStatus(`${allDeployments.length} deployment${allDeployments.length !== 1 ? 's' : ''}`);
        setLastUpdated();
        scheduleNextRefresh(allDeployments);
    } catch (err) {
        showError(err);
        setStatus('Refresh failed');
    } finally {
        refreshInProgress = false;
    }
}

let rollingRefreshTimer = null;
function scheduleNextRefresh(deployments) {
    clearTimeout(rollingRefreshTimer);
    const hasProgressing = deployments.some((d) => d.status === 'progressing');
    if (hasProgressing) {
        rollingRefreshTimer = setTimeout(() => refresh(), 10_000);
    }
}

function setStatus(text) {
    document.getElementById('statusPanel').textContent = text;
}

function showError(err) {
    const list = document.getElementById('deploymentList');
    const msg = err?.message || String(err);
    const details = err?.details ? `\n\n${err.details}` : '';
    list.innerHTML = `<div class="error-panel"><strong>Failed to fetch deployments</strong><pre>${escapeHtml(msg + details)}</pre></div>`;
}

// --- Counts ---
function updateCounts(deployments) {
    const failing = deployments.filter((d) => isFailingStatus(d.status)).length;
    const count = document.getElementById('deploymentsCount');
    if (failing > 0) {
        count.textContent = `${failing} failing`;
        count.style.background = '#ffe0de';
        count.style.color = '#b42318';
    } else {
        count.textContent = deployments.length;
        count.style.background = '';
        count.style.color = '';
    }
}

// --- Filter ---
function depHasTrello(dep) {
    const cacheKey = `${dep.name}/${dep.gitSha}`;
    const pr = prCache.get(cacheKey);
    return Boolean(pr?.trelloUrl);
}

function matchesFilter(dep) {
    if (activeFilter === 'all') { return true; }
    if (activeFilter === 'healthy') { return dep.status === 'healthy'; }
    if (activeFilter === 'failing') { return isFailingStatus(dep.status); }
    if (activeFilter === 'progressing') { return dep.status === 'progressing'; }
    if (activeFilter === 'scaled-down') { return dep.status === 'scaled-down'; }
    if (activeFilter === 'has-trello') { return depHasTrello(dep); }
    return true;
}

// --- Pipeline card clicks ---
document.getElementById('pipelineList').addEventListener('click', (e) => {
    const copyBtn = e.target.closest('.copy-errors-btn');
    if (copyBtn) {
        e.preventDefault();
        e.stopPropagation();
        const errDiv = copyBtn.closest('.pipeline-errors');
        const card = copyBtn.closest('.pipeline-card');
        const errors = JSON.parse(errDiv?.dataset.errors || '[]');
        const prNumber = card?.dataset.prNumber;
        const prTitle = card?.dataset.prTitle;
        const prUrl = card?.dataset.prUrl;
        const prLabel = prNumber ? `GitHub PR #${prNumber}${prTitle ? ` - ${prTitle}` : ''}${prUrl ? ` (${prUrl})` : ''}` : '';
        const text = `${prLabel}\n\nErrors:\n${errors.join('\n')}`.trim();
        navigator.clipboard.writeText(text);
        copyBtn.textContent = 'Copied!';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 2000);
        return;
    }
    const rerunBtn = e.target.closest('.pipeline-rerun-btn');
    if (rerunBtn) {
        e.preventDefault();
        e.stopPropagation();
        const card = rerunBtn.closest('.pipeline-card');
        const buildId = parseInt(card?.dataset.buildId, 10);
        const config = loadConfig();
        rerunBtn.disabled = true;
        rerunBtn.textContent = '↺ Rerunning…';
        window.kubeDashboard.rerunFailedJobs({ org: config.azureOrg, project: config.azureProject, buildId })
            .then(() => {
                rerunBtn.textContent = '✓ Queued';
                setTimeout(() => refreshPipelines(), 3000);
            })
            .catch((err) => {
                rerunBtn.disabled = false;
                rerunBtn.textContent = '↺ Rerun failed jobs';
                console.error('[rerun]', err);
                alert(`Failed to rerun: ${err.message}`);
            });
        return;
    }

    const link = e.target.closest('.pr-row-link, .trello-link, .pipeline-link');
    if (link) {
        window.kubeDashboard.openExternal(link.dataset.url);
    }
});

// --- Deployment view toggle ---
(function () {
    const list = document.getElementById('deploymentList');
    const btnList = document.getElementById('viewToggleList');
    const btnGrid = document.getElementById('viewToggleGrid');
    const saved = localStorage.getItem('deploymentView') || 'list';

    function setView(mode) {
        const isGrid = mode === 'grid';
        list.classList.toggle('is-grid', isGrid);
        btnList.classList.toggle('is-active', !isGrid);
        btnGrid.classList.toggle('is-active', isGrid);
        localStorage.setItem('deploymentView', mode);
    }

    setView(saved);
    btnList?.addEventListener('click', () => { setView('list'); if (latestDeployments) { renderDeploymentList(latestDeployments); } });
    btnGrid?.addEventListener('click', () => { setView('grid'); if (latestDeployments) { renderDeploymentList(latestDeployments); } });
}());

function openIssuesModal(dep) {
    const modal = document.getElementById('issuesModal');
    const body = document.getElementById('issuesModalBody');
    const title = document.getElementById('issuesModalTitle');
    if (!modal || !body) { return; }
    title.textContent = `Issues — ${dep.name}`;

    const rows = dep.failures.map((f) => {
        let typeLabel = '';
        let detail = '';
        if (f.type === 'crash-loop') {
            typeLabel = '<span class="issue-badge issue-badge--crash">CrashLoopBackOff</span>';
            detail = `<div class="issue-detail">${escapeHtml(f.container)} in pod <code>${escapeHtml(f.pod)}</code> — ${f.restarts} restart${f.restarts !== 1 ? 's' : ''}</div>`;
        } else if (f.type === 'oom') {
            typeLabel = '<span class="issue-badge issue-badge--oom">OOMKilled</span>';
            detail = `<div class="issue-detail">${escapeHtml(f.container)} in pod <code>${escapeHtml(f.pod)}</code> — ${f.restarts} restart${f.restarts !== 1 ? 's' : ''}</div>`;
        } else if (f.type === 'image-pull') {
            typeLabel = '<span class="issue-badge issue-badge--image">ImagePullBackOff</span>';
            detail = `<div class="issue-detail">${escapeHtml(f.message)}</div>`;
        } else if (f.type === 'event') {
            typeLabel = '<span class="issue-badge issue-badge--event">Event</span>';
            const countLabel = f.count > 1 ? ` <span class="issue-count">×${f.count}</span>` : '';
            detail = `<div class="issue-detail">${escapeHtml(f.message)}${countLabel}</div>`;
        } else {
            typeLabel = '<span class="issue-badge issue-badge--event">Warning</span>';
            detail = `<div class="issue-detail">${escapeHtml(f.message || '')}</div>`;
        }
        return `<div class="issue-row">${typeLabel}${detail}</div>`;
    });

    const podRows = dep.pods.filter((p) => p.status !== 'Running' && p.status !== 'Completed').map((p) => `
        <div class="issue-pod-row">
            <code class="issue-pod-name">${escapeHtml(p.name)}</code>
            <span class="issue-pod-status issue-badge issue-badge--crash">${escapeHtml(p.status)}</span>
            ${p.restarts > 0 ? `<span class="issue-pod-restarts">${p.restarts} restart${p.restarts !== 1 ? 's' : ''}</span>` : ''}
        </div>`).join('');

    body.innerHTML = `
        <section class="issue-section">
            <h4 class="issue-section-title">Detected issues</h4>
            ${rows.join('')}
        </section>
        ${podRows ? `<section class="issue-section">
            <h4 class="issue-section-title">Unhealthy pods</h4>
            ${podRows}
        </section>` : ''}
    `;
    modal.showModal();
}

function openHistoryModal(depName, depNamespace, historyEl) {
    const modal = document.getElementById('historyModal');
    const body = document.getElementById('historyModalBody');
    const title = document.getElementById('historyModalTitle');
    if (!modal || !body || !historyEl) { return; }
    title.textContent = depName;
    body.innerHTML = historyEl.innerHTML;
    body.dataset.depName = depName;
    body.dataset.depNamespace = depNamespace || '';
    // If the current revision is a local build, show Deploy master at the top
    const dep = (typeof latestDeployments !== 'undefined' ? latestDeployments : []).find((d) => d.name === depName);
    const isLocalBuild = dep?.imageTag?.startsWith('local-build');
    const existingBtn = body.querySelector('.deploy-master-btn-modal');
    if (existingBtn) { existingBtn.remove(); }
    if (isLocalBuild && dep.imageRepoName) {
        const btn = document.createElement('button');
        btn.className = 'deploy-master-btn deploy-master-btn-modal';
        btn.dataset.depName = depName;
        btn.dataset.imageRepo = dep.imageRepoName;
        btn.title = 'Deploy master SHA directly via kubectl set image';
        btn.textContent = 'Deploy master';
        body.prepend(btn);
    }
    modal.showModal();
    body.querySelectorAll('.rollout-row[data-sha][data-repo]').forEach(async (row) => {
        const titleEl = row.querySelector('span.rollout-pr-title');
        try {
            const pr = await window.kubeDashboard.fetchPrForSha(row.dataset.sha, row.dataset.repo, initialConfig.githubOrg);
            if (titleEl) {
                titleEl.innerHTML = pr?.title
                    ? (pr.url ? `<span class="rollout-pr-link" data-url="${escapeHtml(pr.url)}">#${pr.number} ${escapeHtml(pr.title)}</span>` : escapeHtml(pr.title))
                    : '';
            }
        } catch { if (titleEl) { titleEl.textContent = ''; } }
    });
}

// --- Card expand/collapse + PR links ---
document.getElementById('deploymentList').addEventListener('click', (e) => {
    // Handle PR/Trello/Datadog link clicks without toggling expand
    const link = e.target.closest('.pr-row-link, .trello-link, .datadog-link, .rollout-pr-link, .grid-pr-title');
    if (link) {
        e.stopPropagation();
        window.kubeDashboard.openExternal(link.dataset.url);
        return;
    }

    // Handle logs button
    const logsBtn = e.target.closest('.logs-open-btn');
    if (logsBtn) {
        e.stopPropagation();
        const depName = logsBtn.dataset.depName;
        const depNs = logsBtn.closest('.deployment-card')?.dataset.name?.split('/')[0] || '';
        const dep = latestDeployments.find((d) => d.name === depName && (!depNs || d.namespace === depNs));
        const pods = dep?.pods?.map((p) => p.name).filter(Boolean) || [];
        const podObjects = dep?.pods || [];
        const config = loadConfig();
        const matchLabels = dep?.labels || {};
        const selector = Object.entries(matchLabels).map(([k, v]) => `${k}=${v}`).join(',') || null;
        const latestRollout = dep?.rollouts?.[0];
        const deployMeta = {
            branch: latestRollout?.branch || null,
            imageTag: latestRollout?.imageTag || null,
            gitSha: dep?.gitSha || null,
        };
        openLogsModal({ depName, pods, podObjects, context: config.context, namespace: dep?.namespace || config.namespace, selector, deployMeta, initialMode: 'live' });
        return;
    }

    // Handle deploy-from-master button
    const deployMasterBtn = e.target.closest('.deploy-master-btn');
    if (deployMasterBtn) {
        e.stopPropagation();
        const depName = deployMasterBtn.dataset.depName;
        const imageRepoName = deployMasterBtn.dataset.imageRepo;
        const config = loadConfig();
        if (!config.githubOrg) {
            alert('GitHub org must be configured in Settings.');
            return;
        }
        const dep = (typeof latestDeployments !== 'undefined' ? latestDeployments : []).find((d) => d.name === depName);
        const namespace = dep?.namespace || config.namespace;
        if (!confirm(`Deploy master of "${imageRepoName}" to ${namespace}?\n\nThis fetches the latest master SHA from GitHub and updates the deployment directly.`)) { return; }
        deployMasterBtn.disabled = true;
        deployMasterBtn.textContent = 'Deploying…';
        window.kubeDashboard.deployMaster({ context: config.context, namespace, name: depName, imageRepoName, githubOrg: config.githubOrg })
            .then((res) => {
                if (res.ok) {
                    deployMasterBtn.textContent = 'Deploying…';
                    showToast(`Deploying master of ${imageRepoName} (${res.sha?.slice(0, 7)})`);
                    // Kick off rapid polling so the rollout progress shows up immediately
                    clearTimeout(_deploymentPollTimer);
                    _deploymentPollTimer = setTimeout(schedulePoll, 3_000);
                } else {
                    deployMasterBtn.disabled = false;
                    deployMasterBtn.textContent = 'Deploy master';
                    showToast(`Failed: ${res.error?.message || 'Unknown error'}`, 'error');
                }
            });
        return;
    }

    // Handle restart button
    const restartBtn = e.target.closest('.restart-btn');
    if (restartBtn) {
        e.stopPropagation();
        const depName = restartBtn.dataset.depName;
        const depNs = restartBtn.closest('.deployment-card')?.dataset.name?.split('/')[0] || '';
        const dep = latestDeployments.find((d) => d.name === depName && (!depNs || d.namespace === depNs));
        const config = loadConfig();
        openRestartModal({ depName, namespace: dep?.namespace || config.namespace, context: config.context });
        return;
    }

    // Handle rollback button
    const rollbackBtn = e.target.closest('.rollout-rollback-btn');
    if (rollbackBtn) {
        e.stopPropagation();
        const row = rollbackBtn.closest('.rollout-row');
        const card = rollbackBtn.closest('.deployment-card');
        const depName = card?.dataset.depName || document.getElementById('historyModalBody')?.dataset.depName;
        const depNs = card?.dataset.name?.split('/')[0] || '';
        const revision = rollbackBtn.dataset.revision;
        const prTitleEl = row?.querySelector('.rollout-pr-title, .rollout-info');
        const prTitle = prTitleEl?.textContent?.trim();
        const tagEl = row?.querySelector('.rollout-tag');
        const tag = tagEl?.textContent?.trim();
        const config = loadConfig();
        const depForRollback = latestDeployments.find((d) => d.name === depName && (!depNs || d.namespace === depNs));
        openRollbackModal({ depName, namespace: depForRollback?.namespace || config.namespace, context: config.context, revision, prTitle, tag });
        return;
    }

    // Handle issues button
    if (e.target.closest('.grid-pods-btn')) {
        e.stopPropagation();
        const btn = e.target.closest('.grid-pods-btn');
        const depName = btn.dataset.depName;
        const dep = latestDeployments.find((d) => d.name === depName);
        if (dep) { openPodModal(dep); }
        return;
    }

    if (e.target.closest('.grid-issues-btn')) {
        e.stopPropagation();
        const btn = e.target.closest('.grid-issues-btn');
        const card = btn.closest('.deployment-card');
        const depName = card?.dataset.depName || '';
        const dep = latestDeployments.find((d) => d.name === depName);
        if (dep) { openIssuesModal(dep); }
        return;
    }

    // Handle history buttons (both grid and list)
    if (e.target.closest('.grid-history-btn, .rollout-history-btn')) {
        e.stopPropagation();
        const btn = e.target.closest('.grid-history-btn, .rollout-history-btn');
        const card = btn.closest('.deployment-card');
        const depName = card?.dataset.depName || '';
        const depNs = card?.dataset.name?.split('/')[0] || '';
        const history = card?.querySelector('.rollout-history');
        openHistoryModal(depName, depNs, history);
        return;
    }


    const card = e.target.closest('.deployment-card');
    if (!card) { return; }
    const expand = card.querySelector('.pod-expand');
    const chevron = card.querySelector('.expand-chevron');
    if (!expand) { return; }
    const isOpen = !expand.classList.contains('hidden');
    expand.classList.toggle('hidden', isOpen);
    if (chevron) { chevron.textContent = isOpen ? '›' : '˅'; }
    card.classList.toggle('is-expanded', !isOpen);
});

// --- Utilities ---

// --- Init ---
const initialConfig = loadConfig();
updateContextLabel(initialConfig);
updatePipelinesNavVisibility(initialConfig);
renderEnvSwitcher(initialConfig);
populateSettingsForm();

window.kubeDashboard.onUpdateAvailable((_version) => {
    // Banner stays hidden until update is ready to install
});

window.kubeDashboard.onUpdateReady((version) => {
    const banner = document.getElementById('updateBanner');
    const text = document.getElementById('updateBannerText');
    const btn = document.getElementById('updateBannerBtn');
    if (banner && text) {
        text.textContent = `Version ${version} is ready to install`;
        if (btn) btn.style.display = '';
        banner.classList.remove('hidden');
    }
});
document.getElementById('updateBannerBtn')?.addEventListener('click', () => {
    console.log('[updater] install button clicked');
    window.kubeDashboard.installUpdate();
});
document.getElementById('updateBannerDismiss')?.addEventListener('click', () => {
    document.getElementById('updateBanner').classList.add('hidden');
});
const initialPrTopic = initialConfig.githubTopic || initialConfig.namespace;
if (initialConfig.githubOrg && initialPrTopic) {
    switchView('pull-requests');
} else if (initialConfig.namespace) {
    switchView('deployments');
} else {
    setStatus('Save settings to refresh deployments.');
    switchView('settings');
}
// Pre-fetch all data sources in parallel on startup
if (initialConfig.namespace) { refresh(); }
if (initialConfig.azureOrg && initialConfig.azureProject) { refreshPipelines(); }
if (initialConfig.githubOrg && initialPrTopic) { refreshPullRequests(true); }
// Load available namespaces so settings team/dep rows can be populated
loadClusterSettingsIfEmpty();

// Auto-refresh every 2 minutes
let _deploymentPollTimer = null;
async function schedulePoll() {
    const config = loadConfig();
    const namespaces = [...new Set([
        ...(config.teams || []).map((t) => t.namespace),
        ...(config.watchedDeployments || []).map((d) => d.namespace),
    ].filter(Boolean))];

    if (namespaces.length) {
        const checks = await Promise.all(namespaces.map((ns) => window.kubeDashboard.deploymentsChanged({ ...config, namespace: ns }).catch(() => true)));
        if (checks.some(Boolean)) { await refresh(); }
    }

    const isProgressing = latestDeployments.some((d) => d.status === 'progressing');
    _deploymentPollTimer = setTimeout(schedulePoll, isProgressing ? 10_000 : 30_000);
}
_deploymentPollTimer = setTimeout(schedulePoll, 30_000);

// --- PR polling ---
function schedulePrPoll() {
    const cfg = loadConfig();
    const topic = cfg.teams?.[0]?.githubTopic || cfg.teams?.[0]?.namespace;
    if (cfg.githubOrg && topic) {
        window.kubeDashboard.clearPrCache?.();
        refreshPullRequests(true);
    }
    setTimeout(schedulePrPoll, 120_000);
}
setTimeout(schedulePrPoll, 120_000);

// --- Settings export/import ---
// --- Rollback modal ---
let rollbackPending = null;

function openRollbackModal({ depName, namespace, context, revision, prTitle, tag }) {
    rollbackPending = { depName, namespace, context, revision };
    document.getElementById('rollbackModalTitle').textContent = `Roll back deployment to r${revision}?`;
    const parts = [`Deployment: ${depName} in ${namespace}`];
    if (tag) { parts.push(`Image tag: ${tag}`); }
    if (prTitle) { parts.push(`Release: ${prTitle}`); }
    document.getElementById('rollbackModalDesc').textContent = parts.join('\n');
    const status = document.getElementById('rollbackModalStatus');
    status.textContent = '';
    status.className = 'modal-status hidden';
    document.getElementById('rollbackModalActions').classList.remove('hidden');
    document.getElementById('rollbackConfirmBtn').disabled = false;
    document.getElementById('rollbackConfirmBtn').textContent = 'Roll back';
    document.getElementById('rollbackModal').showModal();
}

function closeRollbackModal() {
    document.getElementById('rollbackModal').close();
    rollbackPending = null;
}

document.getElementById('issuesModalCloseBtn')?.addEventListener('click', () => document.getElementById('issuesModal').close());
document.getElementById('issuesModal')?.addEventListener('click', (e) => {
    if (e.target === document.getElementById('issuesModal')) { document.getElementById('issuesModal').close(); }
});
document.getElementById('historyModalCloseBtn')?.addEventListener('click', () => document.getElementById('historyModal').close());
document.getElementById('historyModal')?.addEventListener('click', (e) => {
    if (e.target === document.getElementById('historyModal')) { document.getElementById('historyModal').close(); }
});
document.getElementById('historyModal')?.addEventListener('click', (e) => {
    const link = e.target.closest('.rollout-pr-link');
    if (link) { window.kubeDashboard.openExternal(link.dataset.url); return; }

    const rollbackBtn = e.target.closest('.rollout-rollback-btn');
    if (rollbackBtn) {
        const row = rollbackBtn.closest('.rollout-row');
        const histBody = document.getElementById('historyModalBody');
        const depName = histBody?.dataset.depName;
        const depNsFromModal = histBody?.dataset.depNamespace || '';
        const revision = rollbackBtn.dataset.revision;
        const prTitleEl = row?.querySelector('.rollout-pr-title');
        const prTitle = prTitleEl?.textContent?.trim();
        const config = loadConfig();
        const depForRollback = latestDeployments.find((d) => d.name === depName && (!depNsFromModal || d.namespace === depNsFromModal));
        document.getElementById('historyModal').close();
        openRollbackModal({ depName, namespace: depForRollback?.namespace || depNsFromModal || config.namespace, context: config.context, revision, prTitle });
    }
});

document.getElementById('rollbackCancelBtn')?.addEventListener('click', () => closeRollbackModal());
document.getElementById('rollbackModal')?.addEventListener('click', (e) => {
    if (e.target === document.getElementById('rollbackModal')) { closeRollbackModal(); }
});

// ── Restart modal ─────────────────────────────────────────────────────────
let restartPending = null;

function renderEventTable(events) {
    if (!events.length) { return '<p class="pod-modal-empty">No events</p>'; }
    const rows = events.map((ev) => {
        const age = ev.lastTimestamp ? formatRelativeTime(ev.lastTimestamp) : '—';
        const typeClass = ev.type === 'Warning' ? 'ev-type--warning' : 'ev-type--normal';
        const countBadge = ev.count > 1 ? ` <span class="ev-count">×${ev.count}</span>` : '';
        return `<tr>
            <td><span class="ev-type ${typeClass}">${ev.type}</span></td>
            <td class="ev-reason">${ev.reason}${countBadge}</td>
            <td class="ev-age">${age}</td>
            <td class="ev-message">${ev.message || ''}</td>
        </tr>`;
    }).join('');
    return `<table class="ev-table">
        <thead><tr><th>Type</th><th>Reason</th><th>Age</th><th>Message</th></tr></thead>
        <tbody>${rows}</tbody>
    </table>`;
}

function renderPodTab(dep, pod, podIndex) {
    const statusClass = getPodStatusClass(pod.status);
    const isOk = statusClass === 'is-running';
    const age = pod.startTime ? formatRelativeTime(pod.startTime) : '—';
    const readyLabel = `${pod.readyContainers ?? (pod.ready ? 1 : 0)}/${pod.totalContainers ?? 1}`;
    const crashMsg = pod.crashReason?.message ? `<div class="pod-modal-crash-msg">${pod.crashReason.message.slice(0, 300)}</div>` : '';

    const infoRows = [
        ['Status', `<span class="${isOk ? 'pod-modal-status--ok' : 'pod-modal-status--bad'}">${pod.status}</span>`],
        ['Ready', readyLabel],
        pod.image ? ['Image tag', pod.image] : null,
        pod.nodeName ? ['Node', pod.nodeName] : null,
        ['Age', age],
        pod.restarts > 0 ? ['Restarts', `<span class="${pod.restarts >= 5 ? 'pod-modal-restarts--warn' : ''}">${pod.restarts}${pod.crashReason?.reason ? ` · ${pod.crashReason.reason}` : ''}</span>`] : null,
    ].filter(Boolean);

    const infoHtml = `<table class="dep-info-table"><tbody>
        ${infoRows.map(([k, v]) => `<tr><td class="dep-info-key">${k}</td><td class="dep-info-val">${v}</td></tr>`).join('')}
    </tbody></table>${crashMsg}
    <div style="margin: 10px 0 14px;">
        <button class="pod-modal-logs-btn" data-dep-name="${dep.name}" data-pod-name="${pod.name}">View Logs</button>
    </div>`;

    const podEvents = (dep.events || []).filter((ev) => ev.podName === pod.name);
    const evTitle = '<div class="dep-info-section-title">Events</div>';
    return infoHtml + evTitle + renderEventTable(podEvents);
}

function renderDeploymentTab(dep) {
    const latestRollout = dep.rollouts?.[0];
    // The annotation-based imageTag may be stale after kubectl set image — use the actual image tag
    const actualImageTag = dep.image?.includes(':') ? dep.image.split(':').pop() : null;
    const annotationTag = latestRollout?.imageTag || null;
    const displayTag = actualImageTag || annotationTag;
    const displayBranch = (annotationTag && actualImageTag && annotationTag !== actualImageTag)
        ? null  // annotation is stale, hide stale branch too
        : latestRollout?.branch;
    const infoRows = [
        ['Namespace', dep.namespace],
        ['Image', dep.image || '—'],
        ['Replicas', `${dep.ready ?? 0} / ${dep.desired ?? 1} ready`],
        ['Status', dep.status],
        displayTag ? ['Image tag', displayTag.slice(0, 12)] : null,
        displayBranch ? ['Branch', displayBranch] : null,
        (latestRollout?.deployedBy && displayBranch) ? ['Deployed by', latestRollout.deployedBy] : null,
        latestRollout?.releaseCommit ? ['Commit', latestRollout.releaseCommit.slice(0, 12)] : null,
        dep.gitSha && dep.gitSha !== latestRollout?.imageTag ? ['Version tag', dep.gitSha.slice(0, 12)] : null,
    ].filter(Boolean);

    const mainRows = infoRows.map(([k, v]) => `<tr><td class="dep-info-key">${k}</td><td class="dep-info-val">${v}</td></tr>`).join('');

    const rollouts = (dep.rollouts || []).slice(0, 5);
    const hasBranch = rollouts.some((r) => r.branch);
    const hasBy = rollouts.some((r) => r.deployedBy);
    const rolloutRows = rollouts.map((r) => `<tr>
        <td class="dep-info-val">${r.deployedAt ? formatRelativeTime(r.deployedAt) : '—'}</td>
        <td class="dep-info-val">${r.imageTag ? r.imageTag.slice(0, 12) : '—'}</td>
        ${hasBranch ? `<td class="dep-info-val">${r.branch || '—'}</td>` : ''}
        ${hasBy ? `<td class="dep-info-val">${r.deployedBy || '—'}</td>` : ''}
    </tr>`).join('');

    const historyHtml = rolloutRows ? `<div class="dep-info-section-title">Rollout history</div>
        <table class="ev-table"><thead><tr><th>Age</th><th>Tag</th>${hasBranch ? '<th>Branch</th>' : ''}${hasBy ? '<th>By</th>' : ''}</tr></thead>
        <tbody>${rolloutRows}</tbody></table>` : '';

    const depEvents = (dep.events || []).filter((ev) => !ev.podName);
    const evHtml = '<div class="dep-info-section-title">Events</div>' + renderEventTable(depEvents);

    return `<table class="dep-info-table"><tbody>${mainRows}</tbody></table>${historyHtml}${evHtml}`;
}

function openPodModal(dep, activeTab = 'deployment') {
    document.getElementById('podModalTitle').textContent = dep.name;
    document.getElementById('podModalSubtitle').textContent = `${dep.pods.length} pod${dep.pods.length !== 1 ? 's' : ''} · ${dep.namespace}`;

    const tabs = [
        { id: 'deployment', label: 'Deployment' },
        ...dep.pods.map((pod, i) => {
            const sc = getPodStatusClass(pod.status);
            return { id: `pod-${i}`, label: `Pod ${i + 1}${sc !== 'is-running' ? ' ⚠' : ''}` };
        }),
    ];

    let liveEvents = dep.events || [];

    const buildContentMap = (events) => ({
        deployment: renderDeploymentTab({ ...dep, events }),
        ...Object.fromEntries(dep.pods.map((pod, i) => [`pod-${i}`, renderPodTab({ ...dep, events }, pod, i)])),
    });

    const renderBody = (tabId, contentMap) => {
        const tabsHtml = `<div class="pod-modal-tabs">${tabs.map((t) =>
            `<button class="pod-modal-tab${t.id === tabId ? ' active' : ''}" data-tab="${t.id}">${t.label}</button>`
        ).join('')}</div>`;
        return tabsHtml + `<div class="pod-modal-tab-content">${contentMap[tabId]}</div>`;
    };

    let currentTab = activeTab;
    const body = document.getElementById('podModalBody');

    const redraw = (tabId) => {
        currentTab = tabId;
        body.innerHTML = renderBody(tabId, buildContentMap(liveEvents));
    };

    body.innerHTML = renderBody(activeTab, buildContentMap(liveEvents));
    body.addEventListener('click', (e) => {
        const tab = e.target.closest('.pod-modal-tab');
        if (tab) { redraw(tab.dataset.tab); }
    });

    document.getElementById('podModal').showModal();

    // Fetch fresh events in background and re-render
    const config = loadConfig();
    const podNames = dep.pods.map((p) => p.name);
    window.kubeDashboard.fetchDeploymentEvents({
        context: config.context, namespace: dep.namespace, kubectlPath: config.kubectlPath,
        deploymentName: dep.name, podNames,
    }).then((events) => {
        if (!document.getElementById('podModal').open) { return; }
        liveEvents = events;
        redraw(currentTab);
    }).catch(() => {});
}

document.getElementById('podModal')?.addEventListener('click', (e) => {
    if (e.target === document.getElementById('podModal')) { document.getElementById('podModal').close(); }
});
document.getElementById('podModalCloseBtn')?.addEventListener('click', () => document.getElementById('podModal').close());
document.getElementById('podModal')?.addEventListener('click', (e) => {
    const logsBtn = e.target.closest('.pod-modal-logs-btn');
    if (logsBtn) {
        const depName = logsBtn.dataset.depName;
        const dep = latestDeployments.find((d) => d.name === depName);
        if (dep) {
            document.getElementById('podModal').close();
            const config = loadConfig();
            const matchLabels = dep.selector || {};
            const selector = Object.entries(matchLabels).map(([k, v]) => `${k}=${v}`).join(',') || null;
            const pods = (dep.pods || []).map((p) => p.name);
            const podObjects = dep.pods || [];
            const latestRollout = dep.rolloutHistory?.[0];
            const deployMeta = { branch: latestRollout?.branch || null, imageTag: latestRollout?.imageTag || null, gitSha: dep.gitSha || null };
            const logsModal = document.getElementById('logsModal');
            const onLogsClose = () => { openPodModal(dep); logsModal.removeEventListener('close', onLogsClose); };
            logsModal.addEventListener('close', onLogsClose);
            openLogsModal({ depName: dep.name, pods, podObjects, context: config.context, namespace: dep.namespace || config.namespace, selector, deployMeta, initialMode: 'live' });
        }
    }
});

function openRestartModal({ depName, namespace, context }) {
    restartPending = { depName, namespace, context };
    document.getElementById('restartModalTitle').textContent = `Restart ${depName}?`;
    document.getElementById('restartModalDesc').textContent = `deployment/${depName} in ${namespace}`;
    const status = document.getElementById('restartModalStatus');
    status.textContent = '';
    status.className = 'modal-status hidden';
    document.getElementById('restartModalActions').classList.remove('hidden');
    document.getElementById('restartConfirmBtn').disabled = false;
    document.getElementById('restartConfirmBtn').textContent = 'Restart';
    document.getElementById('restartModal').showModal();
}

function closeRestartModal() {
    document.getElementById('restartModal').close();
    restartPending = null;
}

document.getElementById('restartCancelBtn')?.addEventListener('click', () => closeRestartModal());
document.getElementById('restartModal')?.addEventListener('click', (e) => {
    if (e.target === document.getElementById('restartModal')) { closeRestartModal(); }
});

document.getElementById('restartConfirmBtn')?.addEventListener('click', async () => {
    if (!restartPending) { return; }
    const { depName, namespace, context } = restartPending;
    const config = loadConfig();
    const confirmBtn = document.getElementById('restartConfirmBtn');
    const status = document.getElementById('restartModalStatus');
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Restarting…';
    document.getElementById('restartModalActions').classList.add('hidden');
    status.className = 'modal-status modal-status--info';
    status.textContent = `Running kubectl rollout restart deployment/${depName}…`;

    try {
        await window.kubeDashboard.restartDeployment({
            context: context || config.context,
            namespace,
            name: depName,
            kubectlPath: config.kubectlPath,
        });
        status.className = 'modal-status modal-status--success';
        status.textContent = `Restart initiated. New pods are starting.`;
        setTimeout(() => { closeRestartModal(); refresh(); }, 2000);
    } catch (err) {
        status.className = 'modal-status modal-status--error';
        status.textContent = err?.message || 'Restart failed.';
        document.getElementById('restartModalActions').classList.remove('hidden');
        confirmBtn.disabled = false;
        confirmBtn.textContent = 'Restart';
    }
});

// ── Log modal ──────────────────────────────────────────────────────────────

document.getElementById('rollbackConfirmBtn')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!rollbackPending) { return; }
    const { depName, namespace, context, revision } = rollbackPending;
    const config = loadConfig();
    const confirmBtn = document.getElementById('rollbackConfirmBtn');
    const status = document.getElementById('rollbackModalStatus');
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Rolling back…';
    document.getElementById('rollbackModalActions').classList.add('hidden');
    status.className = 'modal-status modal-status--info';
    status.textContent = `Running kubectl rollout undo deployment/${depName} --to-revision=${revision}…`;

    try {
        await window.kubeDashboard.rollbackDeployment({
            context: context || config.context,
            namespace,
            name: depName,
            revision,
            kubectlPath: config.kubectlPath,
        });
        status.textContent = `Rolled back. Waiting for rollout to complete…`;
        const statusOutput = await window.kubeDashboard.rollbackStatus({
            context: context || config.context,
            namespace,
            name: depName,
            kubectlPath: config.kubectlPath,
        });
        status.className = 'modal-status modal-status--success';
        status.textContent = statusOutput.trim();
        setTimeout(() => {
            closeRollbackModal();
            refresh();
        }, 2000);
    } catch (err) {
        status.className = 'modal-status modal-status--error';
        status.textContent = `Failed: ${err.message}`;
        document.getElementById('rollbackModalActions').classList.remove('hidden');
        confirmBtn.disabled = false;
        confirmBtn.textContent = 'Roll back';
    }
});

window.__loadRawConfig = () => localStorage.getItem(STORAGE_KEYS.config) || '{}';

window.kubeDashboard.onSettingsImport((config) => {
    saveConfig(config);
    populateSettingsForm();
    alert('Settings imported. Refresh to apply.');
});

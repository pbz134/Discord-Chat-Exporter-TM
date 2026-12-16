'use strict';

// ---------------- helpers ----------------
const $ = (id) => document.getElementById(id);
const els = {
    modeTag: $('modeTag'), channelLabel: $('channelLabel'), statusText: $('statusText'),
    countText: $('countText'),
    start: $('btnStart'), stop: $('btnStop'), clear: $('btnClear'), exportBtn: $('btnExport'),
    server: $('btnServer'), cancelServer: $('btnCancelServer'),
    cutoff: $('cutoff'), delayMin: $('delayMin'), delayMax: $('delayMax'), fraction: $('fraction'),
    stallRetries: $('stallRetries'), maxReloads: $('maxReloads'),
    autoJump: $('autoJump'), autoReload: $('autoReload'), autoForum: $('autoForum'), autoResume: $('autoResume'),
    outputDir: $('outputDir'), chooseDir: $('btnChooseDir'), openDir: $('btnOpenDir'),
    procChannels: $('btnProcChannels'), procForum: $('btnProcForum'),
    log: $('log'),
    navBack: $('navBack'), navFwd: $('navFwd'), navReload: $('navReload'),
    navGo: $('navGo'), urlInput: $('urlInput'),
    viewHint: $('viewHint'),
};

const DEFAULT_SETTINGS = {
    cutoff: '',
    delayMinMs: 1000,
    delayMaxMs: 3000,
    scrollFraction: 0.8,
    stallRetriesBeforeReload: 3,
    maxReloadCycles: 4,
    autoJumpToOldest: true,
    autoReloadOnStall: true,
    autoContinueForum: true,
    autoResume: true,
};

let settings = loadSettings();
let pageState = null;
let postProcessing = false;

function loadSettings() {
    try {
        return Object.assign({}, DEFAULT_SETTINGS, JSON.parse(localStorage.getItem('dexapp_settings') || '{}'));
    } catch (e) { return Object.assign({}, DEFAULT_SETTINGS); }
}
function saveSettings() {
    localStorage.setItem('dexapp_settings', JSON.stringify(settings));
}
function clampNum(v, min, max, fallback) {
    const n = Number(v);
    if (isNaN(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}
function collectSettings() {
    settings = {
        cutoff: els.cutoff.value || '',
        delayMinMs: clampNum(els.delayMin.value, 300, 60000, 1000),
        delayMaxMs: clampNum(els.delayMax.value, 500, 120000, 3000),
        scrollFraction: clampNum(els.fraction.value, 0.3, 0.95, 0.8),
        stallRetriesBeforeReload: Math.round(clampNum(els.stallRetries.value, 1, 10, 3)),
        maxReloadCycles: Math.round(clampNum(els.maxReloads.value, 1, 20, 4)),
        autoJumpToOldest: els.autoJump.checked,
        autoReloadOnStall: els.autoReload.checked,
        autoContinueForum: els.autoForum.checked,
        autoResume: els.autoResume.checked,
    };
    saveSettings();
    return settings;
}
function applySettingsToUI() {
    els.cutoff.value = settings.cutoff || '';
    els.delayMin.value = settings.delayMinMs;
    els.delayMax.value = settings.delayMaxMs;
    els.fraction.value = settings.scrollFraction;
    els.stallRetries.value = settings.stallRetriesBeforeReload;
    els.maxReloads.value = settings.maxReloadCycles;
    els.autoJump.checked = !!settings.autoJumpToOldest;
    els.autoReload.checked = !!settings.autoReloadOnStall;
    els.autoForum.checked = !!settings.autoContinueForum;
    els.autoResume.checked = !!settings.autoResume;
}

// ---------------- log ----------------
function log(text, level) {
    const line = document.createElement('div');
    line.className = 'line ' + (level || 'info');
    const ts = document.createElement('span');
    ts.className = 'ts';
    ts.textContent = new Date().toLocaleTimeString();
    line.appendChild(ts);
    line.appendChild(document.createTextNode(text));
    els.log.appendChild(line);
    while (els.log.childElementCount > 400) els.log.removeChild(els.log.firstChild);
    els.log.scrollTop = els.log.scrollHeight;
}

// ---------------- engine execution ----------------
// Runs in the Discord page (WebContentsView owned by the main process).
async function execInPage(code, what) {
    try {
        const r = await window.appApi.execInPage(code);
        if (!r || !r.ok) {
            log(`${what || 'Page call'} failed: ${r && r.error ? r.error : 'Discord page not ready'}`, 'warn');
            return null;
        }
        return r.result;
    } catch (e) {
        log(`${what || 'Page call'} failed: ${e.message}`, 'warn');
        return null;
    }
}
async function pushSettingsToEngine() {
    collectSettings();
    await execInPage(`window.__dexEngine && window.__dexEngine.setSettings(${JSON.stringify(settings)})`, 'Settings sync');
}

// ---------------- UI state ----------------
function startLabel() {
    if (pageState && pageState.mode === 'forum') {
        if (pageState.forumCrawl && pageState.forumCrawl.index < pageState.forumCrawl.total) {
            return `Capture Threads (${pageState.forumCrawl.index + 1}/${pageState.forumCrawl.total})`;
        }
        return 'Export Forum Overview';
    }
    return 'Start Capture';
}
function refreshButtons() {
    const running = !!(pageState && pageState.running);
    const crawl = pageState && pageState.serverCrawl;
    els.start.disabled = running;
    els.stop.disabled = !running;
    els.clear.disabled = running;
    els.exportBtn.disabled = running || !(pageState && pageState.count > 0);
    els.server.disabled = running;
    els.cancelServer.style.display = crawl ? '' : 'none';
    els.start.textContent = startLabel();
    if (crawl) {
        els.modeTag.textContent = `server ${Math.min((crawl.index || 0) + 1, crawl.total || 1)}/${crawl.total || 1}`;
    } else {
        const modeNames = {
            loading: 'loading…', login: 'login required', channel: 'channel detected',
            forum: 'forum detected', unknown: 'waiting…',
        };
        els.modeTag.textContent = modeNames[(pageState && pageState.mode) || 'loading'] || '—';
    }
}
function renderPageState(st) {
    pageState = st;
    els.channelLabel.textContent = st.channelLabel || '—';
    els.statusText.textContent = st.status || '';
    els.countText.textContent = `${st.count} messages captured`;
    refreshButtons();
}

// ---------------- main events (engine + downloads + logs) ----------------
function handleMainEvent(evt) {
    if (!evt || !evt.kind) return;
    if (evt.kind === 'log') { log(evt.text, evt.level); return; }
    if (evt.kind === 'engine' && evt.evt) {
        const e = evt.evt;
        if (e.type === 'status') els.statusText.textContent = e.text || '';
        else if (e.type === 'count') els.countText.textContent = `${e.count} messages captured`;
        else if (e.type === 'page-state') renderPageState(e);
        return;
    }
    if (evt.kind === 'download') {
        // logged by main already; nothing extra for now
    }
}

// ---------------- navigation bar ----------------
function normalizeUrl(raw) {
    let v = (raw || '').trim();
    if (!v) return null;
    if (/^https?:\/\//i.test(v)) return v;
    if (/^@me(\/|$)/i.test(v) || /^\d+(\/\d+)*$/.test(v) || /^\d+\/\d+(\/\d+)?$/.test(v)) {
        return 'https://discord.com/channels/' + v.replace(/^\/+/, '');
    }
    return 'https://' + v;
}
function wireNav() {
    els.navBack.onclick = () => window.appApi.navBack();
    els.navFwd.onclick = () => window.appApi.navForward();
    els.navReload.onclick = () => window.appApi.navReload();
    const go = () => {
        const url = normalizeUrl(els.urlInput.value);
        if (!url) return;
        log('Navigating to ' + url);
        window.appApi.loadURL(url);
    };
    els.navGo.onclick = go;
    els.urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
}

// ---------------- buttons ----------------
function wireButtons() {
    const onSettingsChange = () => { collectSettings(); pushSettingsToEngine(); };
    for (const el of [els.cutoff, els.delayMin, els.delayMax, els.fraction, els.stallRetries, els.maxReloads]) {
        el.addEventListener('change', onSettingsChange);
    }
    for (const el of [els.autoJump, els.autoReload, els.autoForum, els.autoResume]) {
        el.addEventListener('change', onSettingsChange);
    }

    els.start.onclick = async () => {
        await pushSettingsToEngine();
        const res = await execInPage(`window.__dexEngine ? window.__dexEngine.start(${JSON.stringify(collectSettings())}) : 'no-engine'`, 'Start');
        if (res === 'busy') log('Capture already running.', 'warn');
        if (res === 'no-engine') log('Engine not injected yet — is Discord fully loaded?', 'error');
    };
    els.stop.onclick = () => execInPage(`window.__dexEngine && window.__dexEngine.stop()`, 'Stop');
    els.clear.onclick = async () => {
        const res = await execInPage(`window.__dexEngine ? window.__dexEngine.clear() : 'no-engine'`, 'Clear');
        if (res === 'busy') log('Cannot clear while capturing.', 'warn');
        if (res === 'ok') { els.countText.textContent = '0 messages captured'; els.exportBtn.disabled = true; }
    };
    els.exportBtn.onclick = async () => {
        const res = await execInPage(`window.__dexEngine ? window.__dexEngine.exportNow() : 'no-engine'`, 'Export');
        if (res === 'busy') log('Cannot export while capturing — press Stop first.', 'warn');
        if (res === 'no-engine') log('Engine not injected yet.', 'error');
    };

    els.server.onclick = async () => {
        const res = await execInPage(`window.__dexEngine ? window.__dexEngine.startServerExport() : 'no-engine'`, 'Server export');
        if (res === 'busy') log('Capture already running.', 'warn');
        if (res === 'active') log('A server export is already in progress — see the status line. Press "Cancel server export" first to restart from channel 1.', 'warn');
        if (res === 'no-guild') log('Open any channel of the server you want to export first.', 'warn');
        if (res === 'no-channels') log('No channel links found — scroll the channel list once, then try again.', 'warn');
        if (res === 'no-engine') log('Engine not injected yet — is Discord fully loaded?', 'error');
        if (res === 'ok') log('Server export started — all sidebar channels are captured one after another.');
    };
    els.cancelServer.onclick = () => execInPage(`window.__dexEngine && window.__dexEngine.cancelServerExport()`, 'Cancel server export');

    els.chooseDir.onclick = async () => {
        const dir = await window.appApi.chooseOutputDir();
        if (dir) { els.outputDir.textContent = dir; log('Output folder: ' + dir); }
    };
    els.openDir.onclick = async () => {
        const err = await window.appApi.openOutputDir();
        if (err) log('Could not open folder: ' + err, 'warn');
    };

    for (const [btn, mode, label] of [
        [els.procChannels, 'channels', 'Channels/DMs'],
        [els.procForum, 'forum', 'Forums'],
    ]) {
        btn.onclick = async () => {
            if (postProcessing) { log('Post-processing already running.', 'warn'); return; }
            postProcessing = true;
            els.procChannels.disabled = true;
            els.procForum.disabled = true;
            log(`Post-processing ${label} … (this can take a while for media downloads)`);
            try {
                const res = await window.appApi.runPostprocess(mode);
                if (!res.ok && res.error) log(res.error, 'error');
            } finally {
                postProcessing = false;
                els.procChannels.disabled = false;
                els.procForum.disabled = false;
            }
        };
    }
}

// ---------------- Discord view events (relayed from main) ----------------
function wireViewEvents() {
    window.appApi.onViewEvent((evt) => {
        if (!evt || !evt.type) return;
        if (evt.type === 'dom-ready') {
            els.viewHint.style.display = 'none';
            (async () => {
                await pushSettingsToEngine();
                // Pull current page state instead of waiting for the engine's
                // first push, so the status pane never sits on "Waiting…".
                const st = await execInPage(`window.__dexEngine ? window.__dexEngine.getState() : null`, 'State');
                if (st && typeof st === 'object' && st.mode) renderPageState(st);
            })();
        } else if (evt.type === 'nav' && evt.url) {
            els.urlInput.value = evt.url;
        } else if (evt.type === 'load-fail') {
            log(`Page failed to load: ${evt.desc} (${evt.code})`, 'error');
        } else if (evt.type === 'crashed') {
            log('Discord renderer crashed — press ⟳ to reload the page.', 'error');
        }
    });
}

// ---------------- Discord view sizing ----------------
// The Discord page is a WebContentsView positioned by the main process; the
// renderer measures its layout area (content-area coordinates) and reports
// bounds on every layout change. This keeps the page pixel-exact regardless
// of window size, maximize or display scaling.
function wireSizing() {
    const wrap = $('viewWrap');
    const send = () => {
        const r = wrap.getBoundingClientRect();
        if (r.width > 1 && r.height > 1) {
            window.appApi.setViewBounds({ x: r.left, y: r.top, width: r.width, height: r.height });
        }
    };
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(send).observe(wrap);
    window.addEventListener('resize', send);
    send();
    // Extra passes after layout has fully settled (first paint, maximize).
    setTimeout(send, 250);
    setTimeout(send, 1200);
}

// ---------------- boot ----------------
window.addEventListener('DOMContentLoaded', async () => {
    applySettingsToUI();
    wireNav();
    wireButtons();
    wireSizing();
    wireViewEvents();

    window.appApi.onMainEvent(handleMainEvent);

    const dir = await window.appApi.getOutputDir();
    els.outputDir.textContent = dir || '';
    els.outputDir.title = dir || '';

    log('App ready. Log in to Discord inside the browser panel if needed.');
});

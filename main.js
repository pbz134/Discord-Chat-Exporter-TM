'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, session, webContents, WebContentsView } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const DISCORD_PARTITION = 'persist:dexsession';
// Chrome-like UA (strips the Electron token) so discord.com serves the normal web client.
const DEFAULT_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let mainWindow = null;
let discordView = null; // WebContentsView hosting discord.com (sized explicitly by main)
let settings = { outputDir: null, lastUrl: null };

// --------------------------------------------------------------------
// Settings persistence (main process side: output dir etc.)
// --------------------------------------------------------------------
function settingsFile() {
    return path.join(app.getPath('userData'), 'settings.json');
}
function loadSettings() {
    try {
        settings = Object.assign(settings, JSON.parse(fs.readFileSync(settingsFile(), 'utf8')));
    } catch (e) { /* first run */ }
    if (!settings.outputDir) {
        settings.outputDir = path.join(app.getPath('downloads'), 'DiscordExports');
    }
}
function saveSettings() {
    try { fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); } catch (e) { /* ignore */ }
}

function sendEvent(evt) {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('main-event', evt);
}
function log(text, level) {
    sendEvent({ kind: 'log', text: String(text), level: level || 'info' });
}

// "<name>.json" already exists -> "<name>2.json", "<name>3.json", ... (matches the tutorial)
function uniqueName(dir, filename) {
    const ext = path.extname(filename);
    const base = path.basename(filename, ext);
    let candidate = path.join(dir, filename);
    let n = 1;
    while (fs.existsSync(candidate)) {
        n++;
        candidate = path.join(dir, `${base}${n}${ext}`);
    }
    return candidate;
}

function getDiscordWebContents() {
    if (discordView && discordView.webContents && !discordView.webContents.isDestroyed()) {
        return discordView.webContents;
    }
    return webContents.getAllWebContents().find((wc) => {
        try { return /(^|\.)discord\.com$/i.test(new URL(wc.getURL()).hostname); }
        catch (e) { return false; }
    }) || null;
}

function forwardView(evt) {
    sendEvent({ kind: 'view', evt: evt });
}

function createDiscordView() {
    discordView = new WebContentsView({
        webPreferences: {
            preload: path.join(__dirname, 'renderer', 'preload-webview.js'),
            contextIsolation: true,
            nodeIntegration: false,
            spellcheck: false,
            partition: DISCORD_PARTITION,
        },
    });
    const wc = discordView.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));

    // Engine injection on every (re)load of the Discord page.
    wc.on('dom-ready', async () => {
        try {
            const src = fs.readFileSync(path.join(__dirname, 'engine', 'dex-engine.js'), 'utf8');
            await wc.executeJavaScript(src);
            log('Capture engine injected.');
        } catch (err) {
            log('Engine injection failed: ' + err.message, 'error');
        }
        forwardView({ type: 'dom-ready' });
    });

    wc.on('did-navigate', (_e, url) => {
        if (url) {
            settings.lastUrl = url;
            saveSettings();
        }
        forwardView({ type: 'nav', url: url });
    });
    wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
        if (!isMainFrame || !url) return;
        settings.lastUrl = url;
        saveSettings();
        forwardView({ type: 'nav', url: url });
    });
    wc.on('did-fail-load', (_e, errorCode, errorDescription, url, isMainFrame) => {
        if (isMainFrame && errorCode !== -3) forwardView({ type: 'load-fail', url, code: errorCode, desc: errorDescription });
    });
    wc.on('render-process-gone', () => forwardView({ type: 'crashed' }));

    // Belt-and-braces: if the preload bridge is ever unavailable, the engine
    // falls back to console logging - pick those events up here.
    wc.on('console-message', (_e, _level, message) => {
        const m = String(message || '');
        const i = m.indexOf('[DEX evt]');
        if (i === -1) return;
        try {
            const rest = m.slice(i + '[DEX evt]'.length).trim();
            const type = rest.split(/\s+/)[0];
            const brace = m.indexOf('{');
            const data = brace !== -1 ? JSON.parse(m.slice(brace)) : {};
            if (type) sendEvent({ kind: 'engine', evt: Object.assign({ type: type }, data) });
        } catch (err) { /* not a parseable event */ }
    });

    mainWindow.contentView.addChildView(discordView);
    // Initial guess until the renderer reports exact layout bounds (navbar ~50px).
    const [cw, ch] = mainWindow.getContentSize();
    discordView.setBounds({ x: 0, y: 50, width: cw, height: Math.max(1, ch - 50) });

    wc.loadURL(settings.lastUrl && /^https?:\/\//i.test(settings.lastUrl)
        ? settings.lastUrl
        : 'https://discord.com/');

    mainWindow.on('focus', () => {
        try { if (!wc.isDestroyed()) wc.focus(); } catch (e) { /* ignore */ }
    });
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1500,
        height: 950,
        minWidth: 1080,
        minHeight: 640,
        autoHideMenuBar: true,
        backgroundColor: '#1e1f22',
        title: 'Discord Channel Exporter',
        webPreferences: {
            preload: path.join(__dirname, 'preload-renderer.js'),
            contextIsolation: true,
            nodeIntegration: false,
            spellcheck: false,
        },
    });
    mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
    mainWindow.on('closed', () => { mainWindow = null; });
    createDiscordView();
}

app.whenReady().then(() => {
    loadSettings();

    const ses = session.fromPartition(DISCORD_PARTITION);
    ses.setUserAgent(DEFAULT_UA);
    ses.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
    try { fs.mkdirSync(settings.outputDir, { recursive: true }); } catch (e) { /* ignore */ }

    // Silent downloads: every file the capture engine "downloads" lands in the
    // output folder directly - no Save-As dialogs, numeric suffixes on collision.
    ses.on('will-download', (event, item) => {
        try {
            fs.mkdirSync(settings.outputDir, { recursive: true });
            const savePath = uniqueName(settings.outputDir, item.getFilename());
            item.setSavePath(savePath);
            const name = path.basename(savePath);
            log(`Saving ${name} …`);
            item.on('updated', (_e, state) => {
                if (state === 'interrupted') log(`Download interrupted: ${name}`, 'warn');
            });
            item.once('done', (_e, state) => {
                if (state === 'completed') log(`Saved: ${name}`);
                else log(`Download ${state}: ${name}`, state === 'cancelled' ? 'warn' : 'error');
            });
        } catch (err) {
            log(`Download redirect failed (${err.message}) - falling back to Save-As dialog.`, 'warn');
        }
    });

    createWindow();
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', () => {
    // Remember the page the user was on so the next launch restores it.
    const wc = getDiscordWebContents();
    if (wc) {
        try {
            const u = wc.getURL();
            if (/^https?:\/\//i.test(u)) settings.lastUrl = u;
        } catch (e) { /* ignore */ }
        saveSettings();
    }
    if (process.platform !== 'darwin') app.quit();
});

// --------------------------------------------------------------------
// IPC: paths / output folder
// --------------------------------------------------------------------
ipcMain.handle('paths:get', () => ({
    webviewPreload: path.join(__dirname, 'renderer', 'preload-webview.js'),
}));

// Position/size of the Discord page area (renderer measures its own layout in
// content-area coordinates and reports here; called on every resize).
ipcMain.on('view:bounds', (_e, b) => {
    if (!discordView || !mainWindow || mainWindow.isDestroyed()) return;
    if (!b || [b.x, b.y, b.width, b.height].some((v) => typeof v !== 'number' || !isFinite(v))) return;
    try {
        discordView.setBounds({
            x: Math.max(0, Math.round(b.x)),
            y: Math.max(0, Math.round(b.y)),
            width: Math.max(1, Math.round(b.width)),
            height: Math.max(1, Math.round(b.height)),
        });
    } catch (err) { /* ignore */ }
});

// Execute capture-engine calls inside the Discord page.
ipcMain.handle('page:exec', async (_e, code) => {
    const wc = getDiscordWebContents();
    if (!wc || typeof code !== 'string') return { ok: false, error: 'Discord page not ready' };
    try {
        return { ok: true, result: await wc.executeJavaScript(code, false) };
    } catch (err) {
        return { ok: false, error: err.message };
    }
});

ipcMain.handle('view:loadurl', (_e, url) => {
    const wc = getDiscordWebContents();
    if (!wc || typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
    wc.loadURL(url);
    return true;
});
ipcMain.on('view:back', () => { const wc = getDiscordWebContents(); if (wc) try { wc.goBack(); } catch (err) { /* ignore */ } });
ipcMain.on('view:fwd', () => { const wc = getDiscordWebContents(); if (wc) try { wc.goForward(); } catch (err) { /* ignore */ } });
ipcMain.on('view:reload', () => { const wc = getDiscordWebContents(); if (wc) try { wc.reload(); } catch (err) { /* ignore */ } });

ipcMain.handle('output:get', () => settings.outputDir);

ipcMain.handle('output:set', (_e, dir) => {
    if (dir) {
        settings.outputDir = dir;
        saveSettings();
        try { fs.mkdirSync(dir, { recursive: true }); } catch (err) { /* ignore */ }
    }
    return settings.outputDir;
});

ipcMain.handle('output:choose', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
        title: 'Choose output folder',
        properties: ['openDirectory', 'createDirectory'],
        defaultPath: settings.outputDir,
    });
    if (!res.canceled && res.filePaths[0]) {
        settings.outputDir = res.filePaths[0];
        saveSettings();
        try { fs.mkdirSync(settings.outputDir, { recursive: true }); } catch (err) { /* ignore */ }
    }
    return settings.outputDir;
});

ipcMain.handle('output:open', async () => {
    try { fs.mkdirSync(settings.outputDir, { recursive: true }); } catch (err) { /* ignore */ }
    const err = await shell.openPath(settings.outputDir);
    return err || null;
});

// --------------------------------------------------------------------
// (Engine injection now happens automatically in createDiscordView on
// every dom-ready of the Discord page.)
// --------------------------------------------------------------------

// Events emitted by the capture engine inside the page.
ipcMain.on('dex-engine-event', (_e, evt) => {
    if (evt && typeof evt === 'object') sendEvent({ kind: 'engine', evt });
});

// Real OS-level scroll input (same Chromium pipeline as a physical mouse wheel).
ipcMain.on('dex-real-wheel', (_e, payload) => {
    const wc = getDiscordWebContents();
    if (!wc || !payload) return;
    wc.sendInputEvent({
        type: 'mouseWheel',
        x: Math.max(0, payload.x | 0),
        y: Math.max(0, payload.y | 0),
        deltaX: 0,
        deltaY: payload.deltaY | 0,
    });
});

// --------------------------------------------------------------------
// IPC: post-processing (bundled process.py / processFORUM.py)
// --------------------------------------------------------------------
ipcMain.handle('postprocess:run', (_e, mode) => new Promise((resolve) => {
    const scriptName = mode === 'forum' ? 'processFORUM.py' : 'process.py';
    const base = app.isPackaged
        ? path.join(process.resourcesPath, 'resources')
        : path.join(__dirname, 'resources');
    const scriptPath = path.join(base, scriptName);
    if (!fs.existsSync(scriptPath)) {
        resolve({ ok: false, error: 'Bundled script not found: ' + scriptPath });
        return;
    }
    try { fs.mkdirSync(settings.outputDir, { recursive: true }); } catch (err) { /* ignore */ }

    const candidates = ['python', 'python3', 'py'];
    let idx = 0;
    let settled = false;
    let current = null;

    const finish = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
    };

    const tryNext = () => {
        if (settled) return;
        if (idx >= candidates.length) {
            finish({ ok: false, error: 'Python not found. Install Python 3 and make sure "python" is on PATH.' });
            return;
        }
        const cmd = candidates[idx++];
        log(`Running ${scriptName} with "${cmd}" …`);
        let proc = null;
        try {
            // UTF-8 mode: Windows consoles default to cp1252, which cannot
            // encode the emojis in Discord export file names (crashed
            // process.py on its first print of a renamed file).
            proc = spawn(cmd, [scriptPath, settings.outputDir], {
                cwd: settings.outputDir,
                env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
            });
        } catch (err) {
            tryNext();
            return;
        }
        current = proc;
        const pump = (chunk, isError) => {
            for (const line of String(chunk).split(/\r?\n/)) {
                if (line.trim()) log(`[process] ${line}`, isError ? 'error' : 'info');
            }
        };
        proc.stdout.on('data', (d) => pump(d, false));
        proc.stderr.on('data', (d) => pump(d, true));
        proc.on('error', (err) => {
            if (err.code === 'ENOENT') { tryNext(); return; }
            log(`Post-process error: ${err.message}`, 'error');
            finish({ ok: false, error: err.message });
        });
        proc.on('close', (code) => {
            if (code === 0) log(`Post-processing finished. Results are in "${path.join(settings.outputDir, '_processed')}".`);
            else log(`Post-process exited with code ${code}.`, code === null ? 'warn' : 'error');
            finish({ ok: code === 0, code });
        });
    };

    tryNext();
}));

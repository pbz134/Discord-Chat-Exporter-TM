'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Bridge injected INTO the discord.com webview.
// The capture engine (engine/dex-engine.js) uses window.dexBridge to:
//   - emit status/count/state events to the app UI (relayed via main)
//   - request REAL OS-level wheel input for stall recovery
contextBridge.exposeInMainWorld('dexBridge', {
    emit: (evt) => { try { ipcRenderer.send('dex-engine-event', evt); } catch (e) { /* ignore */ } },
    realWheel: (deltaY, x, y) => {
        try { ipcRenderer.send('dex-real-wheel', { deltaY: deltaY, x: x, y: y }); } catch (e) { /* ignore */ }
    },
});

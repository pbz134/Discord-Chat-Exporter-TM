'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Bridge for the app's own UI (left settings pane).
// The Discord page itself lives in a WebContentsView owned by the main
// process: navigation, sizing and page calls all go through IPC here.
contextBridge.exposeInMainWorld('appApi', {
    getPaths: () => ipcRenderer.invoke('paths:get'),
    execInPage: (code) => ipcRenderer.invoke('page:exec', code),
    loadURL: (url) => ipcRenderer.invoke('view:loadurl', url),
    navBack: () => ipcRenderer.send('view:back'),
    navForward: () => ipcRenderer.send('view:fwd'),
    navReload: () => ipcRenderer.send('view:reload'),
    setViewBounds: (b) => ipcRenderer.send('view:bounds', b),
    getOutputDir: () => ipcRenderer.invoke('output:get'),
    setOutputDir: (dir) => ipcRenderer.invoke('output:set', dir),
    chooseOutputDir: () => ipcRenderer.invoke('output:choose'),
    openOutputDir: () => ipcRenderer.invoke('output:open'),
    runPostprocess: (mode) => ipcRenderer.invoke('postprocess:run', mode),
    onMainEvent: (cb) => ipcRenderer.on('main-event', (_e, evt) => cb(evt)),
    onViewEvent: (cb) => ipcRenderer.on('view-event', (_e, evt) => cb(evt)),
});

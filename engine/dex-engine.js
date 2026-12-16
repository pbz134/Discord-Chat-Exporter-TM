// ============================================================================
// Discord Channel Exporter - capture engine (Electron version)
//
// Port of "DCE[TamperMonkey].js" v2.3.1 for injection into the app's embedded
// discord.com browser. Differences from the userscript:
//   - No on-page panel: the app's left pane provides all controls; this engine
//     exposes window.__dexEngine = { start, stop, clear, exportNow, setSettings, getState }
//     and emits status/count/page-state events through window.dexBridge.
//   - GM_setValue/GM_getValue -> localStorage (persistent webview partition).
//   - Downloads: the app intercepts them and writes directly to the output
//     folder (no Save-As dialogs).
//   - NEW stall handling: adaptive waits (proceed as soon as Discord actually
//     renders/fetches), real OS-level wheel input for nudges, automatic
//     "scroll up to unload / scroll back down" recovery (the former manual
//     fix), and automatic save+reload+resume as the last resort.
//   - NEW optional auto-jump to the oldest message on start.
//   - Forum crawl can auto-continue thread by thread without extra clicks.
// All DOM extraction logic (channel detection, message/forum parsing,
// filenames, JSON shape) is kept IDENTICAL to the userscript so process.py /
// processFORUM.py keep working unchanged.
// ============================================================================

(function () {
    'use strict';
    if (window.__DEX_LOADED__) return;
    window.__DEX_LOADED__ = true;

    // ---------- Configuration ----------
    const TOP_WAIT_MS       = 2500;
    const MAX_ITERATIONS    = 2000;
    const INCLUDE_REACTION_EMOJI_IMAGES = false;
    const SINGLE_FILE_MAX_MESSAGES = 100_000;
    const SPLIT_PART_SIZE          = 50_000;
    const SAVE_INTERVAL     = 5000;
    const FORUM_STATE_KEY   = 'dex_forum_crawl';

    const DEFAULT_SETTINGS = {
        cutoff: '',
        delayMinMs: 1000,
        delayMaxMs: 3000,
        scrollFraction: 0.8,
        stallRetriesBeforeReload: 3,
        autoReloadOnStall: true,
        maxReloadCycles: 4,
        autoJumpToOldest: true,
        autoContinueForum: true,
        autoResume: true,
    };

    // ---------- State ----------
    const STATE = {
        running: false, stopped: false,
        forumCrawl: false,
        messages: [], capturedIds: new Set(),
        urlToFilename: new Map(), usedFilenames: new Set(),
        channelInfo: null, jsonFilename: '', mediaFolderName: '',
        settings: Object.assign({}, DEFAULT_SETTINGS),
        status: 'Ready',
        stallCount: 0,
        reloadCycles: 0,
        stallReloadsNoProgress: 0,
        lastProgressLen: 0,
        channelLatestId: '',
    };

    // ---------- Storage Helpers (localStorage replaces GM_*) ----------
    function gmSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { console.error('[DEX] storage set failed', e); } }
    function gmGet(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } }
    function gmDel(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }

    function saveStateToStorage(cutoff) {
        if (STATE.forumCrawl) return;
        if (STATE.messages.length === 0) return;
        const stateToSave = {
            messages: STATE.messages,
            capturedIds: Array.from(STATE.capturedIds),
            urlToFilename: Array.from(STATE.urlToFilename.entries()),
            usedFilenames: Array.from(STATE.usedFilenames),
            channelUrl: location.href.split('?')[0].split('#')[0],
            cutoff: cutoff,
            lastMessageId: STATE.messages[STATE.messages.length - 1]?.id || null,
            reloadCycles: STATE.reloadCycles,
            stallReloadsNoProgress: STATE.stallReloadsNoProgress,
            lastProgressLen: STATE.lastProgressLen,
        };
        gmSet('dex_saved_state', JSON.stringify(stateToSave));
    }
    function clearStateFromStorage() { gmDel('dex_saved_state'); }

    function readCrawl(forumId) {
        const s = gmGet(FORUM_STATE_KEY, null);
        if (!s) return null;
        try {
            const p = JSON.parse(s);
            return p.forumId === forumId ? p : null;
        } catch (e) { return null; }
    }

    // ---------- Bridge / events ----------
    function emit(type, data) {
        const evt = Object.assign({ type: type }, data || {});
        if (window.dexBridge && window.dexBridge.emit) window.dexBridge.emit(evt);
        else console.log('[DEX evt]', type, evt);
    }
    function setStatus(t) {
        STATE.status = t;
        emit('status', { text: t });
    }
    function updateCount() {
        emit('count', { count: STATE.messages.length });
    }
    function publicState() {
        const forumView = isForumOverview();
        const info = STATE.channelInfo || getChannelInfo();
        const fi = getForumInfo();
        let crawl = null;
        if (fi) {
            const c = readCrawl(fi.forumId);
            if (c && c.overviewDone) crawl = { index: c.currentIndex, total: (c.threads || []).length };
        }
        const scrawl = readServerCrawl();
        const serverCrawl = scrawl ? {
            index: scrawl.idx,
            total: (scrawl.channels || []).length,
            current: (scrawl.channels && scrawl.channels[scrawl.idx]) ? (scrawl.channels[scrawl.idx].name || '') : '',
        } : null;
        let channelLabel = '';
        if (info && (info.channelName || info.channelId)) {
            channelLabel = (info.isDM ? '@ ' : (forumView ? '[Forum] # ' : '# ')) + (info.channelName || info.channelId);
        } else if (fi) {
            channelLabel = '[Forum] # ' + (fi.forumName || fi.forumId);
        }
        let mode = 'unknown';
        if (/\/login/.test(location.pathname)) mode = 'login';
        else if (forumView) mode = 'forum';
        else if (document.querySelector('[data-list-id="chat-messages"]')) mode = 'channel';
        return {
            url: location.href.split('?')[0],
            mode: mode,
            channelLabel: channelLabel,
            running: STATE.running,
            stopped: STATE.stopped,
            count: STATE.messages.length,
            status: STATE.status,
            forumCrawl: crawl,
            serverCrawl: serverCrawl,
        };
    }
    function pushState(extra) {
        emit('page-state', Object.assign(publicState(), extra || {}));
    }

    // ---------- SPA navigation detection ----------
    let __dexLastUrl = location.href;
    let __dexInitAttempts = 0;

    function __dexOnUrlChange() {
        if (location.href === __dexLastUrl) return;
        __dexLastUrl = location.href;
        console.log('[DEX] URL changed ->', location.href);

        STATE.messages = [];
        STATE.capturedIds = new Set();
        STATE.urlToFilename = new Map();
        STATE.usedFilenames = new Set();
        STATE.channelInfo = null;
        STATE.jsonFilename = '';
        STATE.mediaFolderName = '';
        STATE.running = false;
        STATE.stopped = false;
        STATE.forumCrawl = false;
        STATE.stallCount = 0;
        STATE.channelLatestId = '';
        __dexInitAttempts = 0;

        pushState();
        setTimeout(init, 1200);
    }

    (function __dexHookHistory() {
        const _pushState = history.pushState;
        const _replaceState = history.replaceState;
        history.pushState = function () {
            const r = _pushState.apply(history, arguments);
            try { __dexOnUrlChange(); } catch (e) {}
            return r;
        };
        history.replaceState = function () {
            const r = _replaceState.apply(history, arguments);
            try { __dexOnUrlChange(); } catch (e) {}
            return r;
        };
        window.addEventListener('popstate', __dexOnUrlChange);
        setInterval(__dexOnUrlChange, 500);
    })();

    // Navigate WITHOUT unloading the page: Discord is an SPA and its router
    // reacts to popstate, so pushState + a synthetic popstate switches the
    // channel while the engine (and all its in-memory state) stays alive.
    // The engine is injected into the page itself, so a real page load would
    // always destroy it — SPA navigation avoids that entirely.
    // Fallbacks: click the matching sidebar link, then a full navigation.
    function spaNavigate(url) {
        const target = url.split('?')[0].split('#')[0];
        const path = target.replace(/^https?:\/\/[^/]+/, '');
        console.log('[DEX] SPA navigate ->', target);
        try {
            history.pushState({}, '', target);
            window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
        } catch (e) {
            console.error('[DEX] spaNavigate pushState failed', e);
            location.href = target;
            return;
        }
        setTimeout(() => {
            try {
                const now = location.href.split('?')[0].split('#')[0];
                if (now === target) return; // router switched — done
                const link = document.querySelector(`#channels a[href="${path}"]`);
                if (link) { console.log('[DEX] spaNavigate fallback: sidebar click'); link.click(); return; }
                console.log('[DEX] spaNavigate fallback: full navigation');
                location.href = target;
            } catch (e) { console.error('[DEX] spaNavigate fallback failed', e); }
        }, 1500);
    }

    // ---------- Abort-aware helpers ----------
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    async function abortableSleep(ms) {
        const step = 100;
        const end = Date.now() + ms;
        while (Date.now() < end) {
            if (STATE.stopped) return false;
            await sleep(Math.min(step, end - Date.now()));
        }
        return !STATE.stopped;
    }

    // ---------- Misc helpers ----------
    function simpleHash(str) {
        let h = 0;
        for (let i = 0; i < str.length; i++) { h = ((h << 5) - h) + str.charCodeAt(i); h |= 0; }
        return Math.abs(h).toString(16).padStart(8, '0').slice(0, 8);
    }
    function filenameFromUrl(url) {
        try {
            const u = new URL(url, location.href);
            const s = u.pathname.split('/').filter(Boolean);
            return decodeURIComponent(s[s.length - 1] || 'file');
        } catch (_) { return 'file'; }
    }
    function getLocalFilename(url) {
        if (!url) return '';
        if (STATE.urlToFilename.has(url)) return STATE.urlToFilename.get(url);
        let base = filenameFromUrl(url) || 'file';
        if (STATE.usedFilenames.has(base)) {
            const h = simpleHash(url);
            const dot = base.lastIndexOf('.');
            base = dot > 0 ? base.slice(0, dot) + '_' + h + base.slice(dot) : base + '_' + h;
        }
        STATE.urlToFilename.set(url, base);
        STATE.usedFilenames.add(base);
        return base;
    }
    function toLocalISO(utcString) {
        const d = new Date(utcString); if (isNaN(d.getTime())) return null;
        const off = -d.getTimezoneOffset();
        const sign = off >= 0 ? '+' : '-'; const abs = Math.abs(off);
        return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}` +
               `T${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}:${String(d.getSeconds()).padStart(2,'0')}.` +
               `${String(d.getMilliseconds()).padStart(3,'0')}${sign}${String(Math.floor(abs/60)).padStart(2,'0')}:${String(abs%60).padStart(2,'0')}`;
    }
    function sanitizeFilename(s) {
        return (s || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 180);
    }

    // ---------- Channel / thread / forum detection ----------
    function getChannelInfo() {
        const url = location.href;
        let guildId = '0', channelId = '', isDM = false, isThread = false, parentChannelName = '';
        let forumId = '';

        const dm = url.match(/\/channels\/@me\/(\d+)(?:\/(\d+))?/);
        const sv = url.match(/\/channels\/(\d+)\/(\d+)(?:\/(\d+))?/);

        if (dm) {
            isDM = true;
            channelId = dm[2] || dm[1];
        } else if (sv) {
            guildId = sv[1];
            const parentEl = document.querySelector('[class*="parentChannelName_"]');
            if (sv[3]) {
                if (parentEl) {
                    isThread = true;
                    forumId = sv[2];
                    channelId = sv[3];
                    parentChannelName = parentEl.textContent.trim();
                } else {
                    channelId = sv[2];
                }
            } else {
                channelId = sv[2];
                if (parentEl) {
                    isThread = true;
                    forumId = channelId;
                    parentChannelName = parentEl.textContent.trim();
                }
            }
        } else {
            return null;
        }

        const parts = document.title.split('|').map((s) => s.trim().replace(/^•\s*/, ''));
        let channelName = '', guildName = '';
        if (parts.length >= 2) {
            const c = parts[1].replace(/^#/, '').replace(/^"|"$/g, '').trim();
            if (c && c.toLowerCase() !== 'discord') channelName = c;
            if (parts.length >= 3) guildName = parts[2];
        }
        if (!channelName) {
            const h = document.querySelector('h1[class*="title_"]');
            if (h) channelName = h.textContent.trim().replace(/^#/, '').replace(/^"|"$/g, '').trim();
        }
        return { guildId, forumId, channelId, isDM, isThread, parentChannelName, channelName, guildName };
    }

    function buildJsonFilename(info) {
        const safeName = sanitizeFilename(info.channelName || info.channelId);
        if (info.isDM) return `Direct Messages - ${safeName} [${info.channelId}].json`;
        if (info.isThread && info.parentChannelName) {
            return `${sanitizeFilename(info.guildName) || info.guildId} - Forum Channels - ` +
                   `${sanitizeFilename(info.parentChannelName)} - ${safeName} [${info.channelId}].json`;
        }
        return `${sanitizeFilename(info.guildName) || info.guildId} - Text Channels - ${safeName} [${info.channelId}].json`;
    }

    function isForumOverview() {
        if (document.querySelector('[data-grid-item-id^="forum-grid-view___card-"]')) return true;
        if (document.querySelector('[data-list-item-id="NO_LIST___forum-channel-header"]')) return true;
        if (document.querySelector('[data-list-id^="forum-channel-list-"]')) return true;
        if (document.querySelector('[data-list-id^="media-channel-list-"]')) return true;
        if (document.querySelector('[data-list-id^="media-channel-grid-"]')) return true;
        return false;
    }

    function isProbablyEmptyForum() {
        if (__dexInitAttempts < 4) return false;
        if (location.href.includes('/@me/')) return false;
        const m = /\/channels\/\d+\/(\d+)(?:\/|$)/.exec(location.href);
        if (!m) return false;
        if (document.querySelector('[data-list-id="chat-messages"]')) return false;
        if (document.querySelector('textarea[class*="slateTextArea"], [role="textbox"]')) return false;
        return true;
    }

    function getForumInfo() {
        const m = location.href.match(/\/channels\/(\d+)\/(\d+)/);
        if (!m) return null;
        const guildId = m[1], forumId = m[2];
        const parts = document.title.split('|').map((s) => s.trim().replace(/^•\s*/, ''));
        let forumName = '', guildName = '';
        if (parts.length >= 2) forumName = parts[1].replace(/^#/, '').replace(/^"|"$/g, '').trim();
        if (parts.length >= 3) guildName = parts[2];
        return { guildId, forumId, forumName, guildName };
    }

    // ---------- Forum overview extraction ----------
    const GERMAN_MONTHS = {
        'januar': 0, 'februar': 1, 'märz': 2, 'april': 3, 'mai': 4, 'juni': 5,
        'juli': 6, 'august': 7, 'september': 8, 'oktober': 9, 'november': 10, 'dezember': 11,
    };
    const EN_MONTHS = {
        january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
        july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
    };

    function parseActivityDate(text) {
        if (!text) return null;
        let m = /Um\s+\w+,\s+(\d+)\.\s+(\w+)\s+(\d{4})\s+um\s+(\d+):(\d+)/i.exec(text);
        if (m) {
            const day = parseInt(m[1], 10);
            const month = GERMAN_MONTHS[m[2].toLowerCase()];
            const year = parseInt(m[3], 10);
            const hour = parseInt(m[4], 10);
            const min = parseInt(m[5], 10);
            if (month !== undefined) {
                const d = new Date(year, month, day, hour, min);
                if (!isNaN(d.getTime())) return toLocalISO(d.toISOString());
            }
        }
        m = /on\s+\w+,\s+(\w+)\s+(\d+),\s+(\d{4})\s+at\s+(\d+):(\d+)\s+(AM|PM)/i.exec(text);
        if (m) {
            const month = EN_MONTHS[m[1].toLowerCase()];
            if (month !== undefined) {
                let hour = parseInt(m[4], 10);
                const min = parseInt(m[5], 10);
                const ampm = m[6].toUpperCase();
                if (ampm === 'PM' && hour < 12) hour += 12;
                if (ampm === 'AM' && hour === 12) hour = 0;
                const d = new Date(parseInt(m[3], 10), month, parseInt(m[2], 10), hour, min);
                if (!isNaN(d.getTime())) return toLocalISO(d.toISOString());
            }
        }
        return null;
    }

    function getForumCards() {
        const out = [];
        for (const el of document.querySelectorAll('[data-grid-item-id^="forum-grid-view___card-"]')) {
            const card = el.closest('li') || el.parentElement;
            if (card && !out.includes(card)) out.push(card);
        }
        return out;
    }

    function extractThreadIdFromCard(card) {
        const focus = card.matches('[data-grid-item-id^="forum-grid-view___card-"]')
            ? card
            : card.querySelector('[data-grid-item-id^="forum-grid-view___card-"]');
        if (!focus) return null;
        const attr = focus.getAttribute('data-grid-item-id') || '';
        const m = /-(\d+)$/.exec(attr);
        return m ? m[1] : null;
    }

    function countThreadsInOverview() {
        const cards = getForumCards();
        if (cards.length) {
            const seen = new Set();
            for (const c of cards) {
                const id = extractThreadIdFromCard(c);
                if (id) seen.add(id);
            }
            return seen.size;
        }
        const list = document.querySelector('[data-list-id^="forum-channel-list-"]');
        if (!list) return 0;
        const seen = new Set();
        for (const c of list.querySelectorAll('[data-item-id]')) {
            const id = c.getAttribute('data-item-id');
            if (id && /^\d+$/.test(id)) seen.add(id);
        }
        return seen.size;
    }

    function extractThreadsFromOverview() {
        const info = getForumInfo();
        if (!info) return [];
        const threads = [];
        const seen = new Set();

        const pairs = [];
        const newCards = getForumCards();
        if (newCards.length) {
            for (const c of newCards) {
                const id = extractThreadIdFromCard(c);
                if (id && !seen.has(id)) { seen.add(id); pairs.push({ card: c, postId: id }); }
            }
        } else {
            const list = document.querySelector('[data-list-id^="forum-channel-list-"]');
            if (!list) return [];
            for (const c of list.querySelectorAll('[data-item-id]')) {
                const id = c.getAttribute('data-item-id');
                if (id && /^\d+$/.test(id) && !seen.has(id)) { seen.add(id); pairs.push({ card: c, postId: id }); }
            }
        }

        for (const { card, postId } of pairs) {
            const titleEl = card.querySelector('h3[class*="title_"]') ||
                            card.querySelector('h3[class*="postTitle"] span') ||
                            card.querySelector('h3[class*="postTitle"]');
            const title = titleEl ? titleEl.textContent.trim() : postId;

            let authorName = '';
            const authorEl = card.querySelector('[class*="author_"] [class*="username_"]') ||
                             card.querySelector('[class*="author_"] [class*="name_"]') ||
                             card.querySelector('span[class*="username_"]');
            if (authorEl) authorName = authorEl.dataset.text || authorEl.textContent.trim();

            let authorAvatar = '';
            const avImg = card.querySelector('[class*="author_"] img');
            if (avImg) {
                const src = avImg.getAttribute('data-safe-src') || avImg.src;
                if (src && src.startsWith('http')) authorAvatar = src;
            }

            const countEl = card.querySelector('[class*="messageCountText_"]');
            const messageCount = countEl ? (parseInt(countEl.textContent.trim(), 10) || 0) : 0;

            let lastActivityText = '';
            const tsEl = card.querySelector('[class*="postCreationTimestamp_"]') ||
                         card.querySelector('[class*="footer_"] [class*="body-sm"]');
            if (tsEl) lastActivityText = tsEl.textContent.trim();
            let lastActivityAt = null;
            for (const hidden of card.querySelectorAll('[class*="hiddenVisually_"]')) {
                const parsed = parseActivityDate(hidden.textContent.trim());
                if (parsed) { lastActivityAt = parsed; break; }
            }
            if (!lastActivityAt) {
                const timeEl = card.querySelector('time[datetime]');
                if (timeEl) lastActivityAt = toLocalISO(timeEl.getAttribute('datetime'));
            }

            let thumbnailSourceUrl = null;
            const anchor = card.querySelector('a[class*="originalLink_"]');
            if (anchor) {
                const safe = anchor.getAttribute('data-safe-src');
                if (safe && safe.startsWith('http')) thumbnailSourceUrl = safe;
            }
            if (!thumbnailSourceUrl) {
                const img = card.querySelector('[class*="imageWrapper"] img') ||
                            card.querySelector('img[class*="imageCover_"]');
                if (img) {
                    const safe = img.getAttribute('data-safe-src');
                    if (safe && safe.startsWith('http')) thumbnailSourceUrl = safe;
                    else if (img.src && img.src.startsWith('http')) thumbnailSourceUrl = img.src;
                }
            }
            let thumbnailWidth = 0, thumbnailHeight = 0;
            const thumbImg = card.querySelector('[class*="imageWrapper"] img') ||
                             card.querySelector('img[class*="imageCover_"]');
            if (thumbImg && thumbImg.naturalWidth && thumbImg.naturalHeight) {
                thumbnailWidth = thumbImg.naturalWidth;
                thumbnailHeight = thumbImg.naturalHeight;
            }

            let excerpt = '';
            const excerptEl = card.querySelector('[id^="message-content-"]');
            if (excerptEl) excerpt = excerptEl.textContent.trim();

            const reactions = [];
            for (const r of card.querySelectorAll('[class*="reactionInner_"]')) {
                const emojiImg = r.querySelector('img.emoji');
                if (!emojiImg) continue;
                const emojiName = emojiImg.dataset.name || emojiImg.alt || '';
                const emojiId = emojiImg.dataset.id || '';
                const emojiImageUrl = (emojiImg.src && emojiImg.src.startsWith('http')) ? emojiImg.src : '';
                const rCountEl = r.querySelector('[class*="reactionCount_"]');
                const count = rCountEl ? (parseInt(rCountEl.textContent.trim(), 10) || 1) : 1;
                if (emojiName) {
                    reactions.push({
                        emoji: { id: emojiId, name: emojiName, imageUrl: emojiImageUrl },
                        count,
                    });
                }
            }

            threads.push({
                id: postId,
                name: title,
                url: `https://discord.com/channels/${info.guildId}/${info.forumId}/${postId}`,
                author: { id: '', name: authorName, avatarUrl: authorAvatar },
                messageCount,
                lastActivityText,
                lastActivityAt,
                thumbnailSourceUrl,
                thumbnailWidth,
                thumbnailHeight,
                excerpt,
                reactions,
            });
        }
        return threads;
    }

    async function loadAllThreadsInOverview() {
        const startEl =
            document.querySelector('[data-grid-item-id^="forum-grid-view___card-"]') ||
            document.querySelector('[data-list-item-id="NO_LIST___forum-channel-header"]') ||
            document.querySelector('[data-list-id^="forum-channel-list-"]');
        if (!startEl) return;

        let el = startEl;
        let scroller = null;
        while (el && el !== document.body) {
            const st = getComputedStyle(el);
            if (st.overflowY === 'auto' || st.overflowY === 'scroll') { scroller = el; break; }
            el = el.parentElement;
        }
        if (!scroller) return;

        const prevBehavior = scroller.style.scrollBehavior;
        scroller.style.scrollBehavior = 'auto';
        let stale = 0;
        while (stale < 3 && !STATE.stopped) {
            const before = countThreadsInOverview();
            scroller.scrollTop = scroller.scrollHeight;
            if (!(await abortableSleep(1200))) break;
            const after = countThreadsInOverview();
            if (after === before) stale++;
            else { stale = 0; setStatus(`Loading threads… ${after} found`); }
        }
        scroller.style.scrollBehavior = prevBehavior;
    }

    async function exportForumOverview(info, threads) {
        const safeGuild = sanitizeFilename(info.guildName) || info.guildId;
        const safeForum = sanitizeFilename(info.forumName || info.forumId);
        const jsonName = `${safeGuild} - Forum Channels - ${safeForum} [${info.forumId}].json`;
        const mediaFolder = jsonName.replace(/\.json$/, '') + '_Files';

        const mediaEntries = [];
        const mediaBySource = new Map();

        function registerMedia(sourceUrl, prefix) {
            if (!sourceUrl || !sourceUrl.startsWith('http')) return null;
            if (mediaBySource.has(sourceUrl)) return mediaBySource.get(sourceUrl).fileName;
            const base = filenameFromUrl(sourceUrl) || 'file';
            const pre = prefix ? prefix + '_' : '';
            let fileName = pre + base;
            let i = 1;
            while (mediaEntries.some((e) => e.fileName === fileName)) {
                const dot = base.lastIndexOf('.');
                fileName = dot > 0
                    ? pre + base.slice(0, dot) + '_' + i + base.slice(dot)
                    : pre + base + '_' + i;
                i++;
            }
            const entry = { fileName: fileName, sourceUrl: sourceUrl };
            mediaEntries.push(entry);
            mediaBySource.set(sourceUrl, entry);
            return fileName;
        }

        const outThreads = [];
        for (const t of threads) {
            const threadFile = `${safeGuild} - Forum Channels - ${safeForum} - ${sanitizeFilename(t.name)} [${t.id}].json`;

            let thumbnail = null;
            if (t.thumbnailSourceUrl) {
                const fn = registerMedia(t.thumbnailSourceUrl, t.id);
                if (fn) {
                    thumbnail = {
                        sourceUrl: t.thumbnailSourceUrl,
                        fileName: fn,
                        localUrl: `${mediaFolder}\\${fn}`,
                        width: t.thumbnailWidth || 0,
                        height: t.thumbnailHeight || 0,
                    };
                }
            }

            const outReactions = [];
            for (const r of t.reactions) {
                const em = r.emoji;
                let localUrl = '';
                if (em.imageUrl) {
                    const fn = registerMedia(em.imageUrl, t.id + '_emoji_' + (em.name || 'e').replace(/[^\w]/g, ''));
                    if (fn) localUrl = `${mediaFolder}\\${fn}`;
                }
                outReactions.push({
                    emoji: { id: em.id || '', name: em.name, imageUrl: localUrl, sourceUrl: em.imageUrl || '' },
                    count: r.count,
                });
            }

            outThreads.push({
                id: t.id,
                name: t.name,
                type: 'GuildPublicThread',
                parentChannelId: info.forumId,
                guildId: info.guildId,
                author: t.author,
                messageCount: t.messageCount,
                lastActivityText: t.lastActivityText,
                lastActivityAt: t.lastActivityAt,
                createdAt: null,
                tags: [],
                reactions: outReactions,
                thumbnail: thumbnail,
                excerpt: t.excerpt,
                isPinned: false,
                isLocked: false,
                isArchived: false,
                threadFileName: threadFile,
            });
        }

        const doc = {
            guild: { id: info.guildId, name: info.guildName || '', iconUrl: '' },
            channel: {
                id: info.forumId,
                type: 'GuildForum',
                name: info.forumName || '',
                topic: '',
                categoryId: null,
                category: null,
            },
            threads: outThreads,
            exportedAt: new Date().toISOString(),
            threadCount: outThreads.length,
        };

        setStatus(`Saving ${jsonName}…`);
        download(jsonName, JSON.stringify(doc, null, 2), 'application/json');
        await sleep(900);

        if (mediaEntries.length) {
            mediaEntries.sort((a, b) => a.fileName.localeCompare(b.fileName));
            const lines = [
                `# Media files for: ${jsonName}`,
                `# Save each file into folder: ${mediaFolder}`,
                `# Format: <filename>\t<url>`,
                ``,
            ];
            for (const e of mediaEntries) lines.push(`${e.fileName}\t${e.sourceUrl}`);
            const mediaName = jsonName.replace(/\.json$/, '') + '_media.txt';
            setStatus(`Saving ${mediaName}…`);
            download(mediaName, lines.join('\n'), 'text/plain');
            await sleep(900);
        }

        setStatus(`Overview saved: ${outThreads.length} threads, ${mediaEntries.length} media files.`);
    }

    function getScroller() {
        const list = document.querySelector('[data-list-id="chat-messages"]');
        if (!list) return null;
        let el = list.parentElement;
        while (el && el !== document.body) {
            const st = getComputedStyle(el);
            if (st.overflowY === 'auto' || st.overflowY === 'scroll') return el;
            el = el.parentElement;
        }
        return null;
    }

    function countRenderedMessages() {
        return document.querySelectorAll('li[id^="chat-messages-"]').length;
    }

    // ID of the bottom-most rendered message (newest messages are at the
    // bottom of the chat list).
    function lastRenderedMessageId() {
        const lis = document.querySelectorAll('li[id^="chat-messages-"]');
        const last = lis.length ? lis[lis.length - 1].id : '';
        const m = last.match(/^chat-messages-\d+-(\d+)$/);
        return m ? m[1] : '';
    }

    // Highest (newest) captured message ID. Snowflake IDs are time-ordered,
    // so the largest ID is the newest message.
    function newestCapturedId() {
        let best = null;
        for (const m of STATE.messages) {
            if (m && m.id && /^\d+$/.test(m.id)) {
                if (best === null || BigInt(m.id) > BigInt(best)) best = m.id;
            }
        }
        return best;
    }

    // ---------- Media-URL picking (lazy-load-safe) ----------
    function pickImageUrl(wrapper) {
        const a = wrapper.querySelector('a[class*="originalLink_"]');
        if (a) {
            const safe = a.getAttribute('data-safe-src');
            if (safe && safe.startsWith('http')) return safe;
            const href = a.getAttribute('href');
            if (href && href.startsWith('http')) return href;
        }
        const img = wrapper.querySelector('img');
        if (img) {
            const safe = img.getAttribute('data-safe-src');
            if (safe && safe.startsWith('http')) return safe;
            if (img.src && !img.src.startsWith('data:')) return img.src;
        }
        return null;
    }

    // ---------- Embed extraction ----------
    function extractEmbed(el) {
        try {
            const out = {
                title: '', url: '', timestamp: null, description: '',
                thumbnail: null, images: [], fields: [], inlineEmojis: [],
            };

            const authorEl = el.querySelector('[class*="embedAuthorName"]');
            if (authorEl) {
                const authorLnk  = el.querySelector('a[class*="embedAuthorNameLink"]');
                const authorIcon = el.querySelector('img[class*="embedAuthorIcon"]');
                out.author = {
                    name: authorEl.textContent.trim(),
                    url: authorLnk ? authorLnk.getAttribute('href') : '',
                    iconUrl: (authorIcon && authorIcon.src && !authorIcon.src.startsWith('data:'))
                        ? STATE.mediaFolderName + '\\' + getLocalFilename(authorIcon.src) : '',
                };
            }

            const titleEl  = el.querySelector('[class*="embedTitle"]');
            const titleLnk = el.querySelector('a[class*="embedTitleLink"]') ||
                             (titleEl ? titleEl.closest('a') : null);
            if (titleEl)  out.title = titleEl.textContent.trim();
            if (titleLnk) out.url   = titleLnk.getAttribute('href') || '';

            const descEl = el.querySelector('[class*="embedDescription"]');
            if (descEl) out.description = descEl.textContent.trim();

            const thumbWrap = el.querySelector('[class*="embedThumbnail"]');
            if (thumbWrap) {
                const url = pickImageUrl(thumbWrap);
                if (url) {
                    const img = thumbWrap.querySelector('img');
                    out.thumbnail = {
                        url: STATE.mediaFolderName + '\\' + getLocalFilename(url),
                        width:  (img && img.naturalWidth)  || 0,
                        height: (img && img.naturalHeight) || 0,
                    };
                }
            }

            const imageContainer = el.querySelector('[class*="embedImage"]');
            if (imageContainer) {
                const wrappers = imageContainer.querySelectorAll('[class*="imageWrapper_"]');
                if (wrappers.length === 0) {
                    const url = pickImageUrl(imageContainer);
                    if (url) out.images.push({
                        url: STATE.mediaFolderName + '\\' + getLocalFilename(url),
                        width: 0, height: 0,
                    });
                } else {
                    for (const w of wrappers) {
                        const url = pickImageUrl(w);
                        if (!url) continue;
                        const img = w.querySelector('img');
                        out.images.push({
                            url: STATE.mediaFolderName + '\\' + getLocalFilename(url),
                            width:  (img && img.naturalWidth)  || 0,
                            height: (img && img.naturalHeight) || 0,
                        });
                    }
                }
            }

            const videoEl = el.querySelector('[class*="embedVideo"] video, video[class*="embedVideo"]');
            if (videoEl) {
                const src = videoEl.currentSrc || videoEl.src ||
                            (videoEl.querySelector('source') ? videoEl.querySelector('source').src : '');
                if (src && src.startsWith('http')) {
                    out.video = {
                        url: STATE.mediaFolderName + '\\' + getLocalFilename(src),
                        width:  videoEl.videoWidth  || 0,
                        height: videoEl.videoHeight || 0,
                    };
                }
            }

            const footerEl = el.querySelector('[class*="embedFooterText"]');
            if (footerEl) {
                const footerIcon = el.querySelector('img[class*="embedFooterIcon"]');
                out.footer = {
                    text: footerEl.textContent.trim(),
                    iconUrl: (footerIcon && footerIcon.src && !footerIcon.src.startsWith('data:'))
                        ? STATE.mediaFolderName + '\\' + getLocalFilename(footerIcon.src) : '',
                };
            }

            for (const field of el.querySelectorAll('[class*="embedField_"]')) {
                const nameEl  = field.querySelector('[class*="embedFieldName"]');
                const valueEl = field.querySelector('[class*="embedFieldValue"]');
                if (nameEl || valueEl) {
                    out.fields.push({
                        name:  nameEl  ? nameEl.textContent.trim()  : '',
                        value: valueEl ? valueEl.textContent.trim()  : '',
                        inline: false,
                    });
                }
            }
            return out;
        } catch (e) { console.error('[DEX] embed error', e); return null; }
    }

    // ---------- Message extraction ----------
    function extractMessage(item) {
        try {
            const idm = item.id.match(/^chat-messages-(\d+)-(\d+)$/);
            if (!idm) return null;
            const messageId = idm[2];
            if (STATE.capturedIds.has(messageId)) return null;

            let authorName = '';
            const wrap = item.querySelector('[id^="message-username-"]');
            if (wrap) {
                const inner = wrap.querySelector('span[class*="username_"]');
                authorName = inner ? (inner.dataset.text || inner.textContent.trim()) : wrap.textContent.trim();
            }
            if (!authorName) {
                for (const s of item.querySelectorAll('span[class*="username_"]')) {
                    if (s.closest('[id^="message-reply-context-"]')) continue;
                    authorName = s.dataset.text || s.textContent.trim();
                    if (authorName) break;
                }
            }

            let avatarUrl = '';
            for (const img of item.querySelectorAll('img[class*="avatar_"]')) {
                if (img.closest('[id^="message-reply-context-"]')) continue;
                if ((img.className || '').includes('avatarDecoration')) continue;
                if (!img.src || img.src.startsWith('data:')) continue;
                avatarUrl = img.src; break;
            }

            const timeEl = item.querySelector('time[datetime]');
            const timestamp = timeEl ? toLocalISO(timeEl.getAttribute('datetime')) : null;
            if (!timestamp) return null;

            let content = '';
            for (const div of item.querySelectorAll('div[id^="message-content-"]')) {
                if (div.closest('[id^="message-reply-context-"]')) continue;
                content = div.textContent.trim(); break;
            }

            let replyInfo = null;
            const replyCtx = item.querySelector('[id^="message-reply-context-"]');
            if (replyCtx) {
                const rA = replyCtx.querySelector('span[class*="username_"]');
                const rC = replyCtx.querySelector('[class*="repliedTextContent"]');
                replyInfo = {
                    author: rA ? (rA.dataset.text || rA.textContent).replace(/^@/, '').trim() : '',
                    content: rC ? rC.textContent.trim() : '',
                };
            }

            const attachments = []; const seen = new Set();

            // 1) Standard image attachments
            for (const a of item.querySelectorAll('a[class*="originalLink_"]')) {
                if (a.closest('[id^="message-reply-context-"]')) continue;
                if (a.closest('article[class*="embedFull_"]')) continue;
                const href = a.getAttribute('href');
                if (!href || !href.startsWith('http') || seen.has(href)) continue;
                seen.add(href);
                const fn = getLocalFilename(href);
                attachments.push({ id: '0', url: STATE.mediaFolderName + '\\' + fn, fileName: fn, fileSizeBytes: 0 });
            }

            // 2) File attachments (non-media, shown as file cards)
            for (const a of item.querySelectorAll('a[class*="fileNameLink_"]')) {
                if (a.closest('[id^="message-reply-context-"]')) continue;
                const href = a.getAttribute('href');
                if (!href || seen.has(href)) continue;
                seen.add(href);
                const fn = href.startsWith('http') ? getLocalFilename(href) : a.textContent.trim();
                let size = 0;
                const cont = a.closest('[class*="file_"]');
                if (cont) {
                    const m = cont.textContent.match(/([\d.]+)\s*(B|KB|MB|GB)/i);
                    if (m) {
                        const v = parseFloat(m[1]); const u = m[2].toUpperCase();
                        size = u === 'KB' ? Math.round(v*1024) : u === 'MB' ? Math.round(v*1024*1024)
                             : u === 'GB' ? Math.round(v*1024*1024*1024) : Math.round(v);
                    }
                }
                attachments.push({ id: '0', url: STATE.mediaFolderName + '\\' + fn, fileName: fn, fileSizeBytes: size });
            }

            // 3) Mosaic media player (videos / audio / some images).
            for (const v of item.querySelectorAll('video, audio')) {
                if (v.closest('[id^="message-reply-context-"]')) continue;
                if (v.closest('article[class*="embedFull_"]')) continue;
                const src = v.src ||
                            (v.querySelector('source') && v.querySelector('source').src) ||
                            v.currentSrc || '';
                if (!src || !src.startsWith('http') || src.startsWith('blob:')) continue;
                if (seen.has(src)) continue;
                seen.add(src);
                const fn = getLocalFilename(src);
                attachments.push({ id: '0', url: STATE.mediaFolderName + '\\' + fn, fileName: fn, fileSizeBytes: 0 });
            }

            // 4) Fallback for cases where the <video>/<audio> src is empty or
            //    lazy-unloaded. The mosaic download anchor carries the CDN URL.
            for (const a of item.querySelectorAll(
                '[class*="hoverButtonGroup_"] a[aria-label="Download"], ' +
                'a[class*="hoverButton_"][aria-label="Download"]'
            )) {
                if (a.closest('[id^="message-reply-context-"]')) continue;
                if (a.closest('article[class*="embedFull_"]')) continue;
                const href = a.getAttribute('href');
                if (!href || !href.startsWith('http') || seen.has(href)) continue;
                seen.add(href);
                const fn = getLocalFilename(href);
                attachments.push({ id: '0', url: STATE.mediaFolderName + '\\' + fn, fileName: fn, fileSizeBytes: 0 });
            }

            const reactions = [];
            for (const r of item.querySelectorAll('[class*="reactionInner_"]')) {
                if (r.closest('[id^="message-reply-context-"]')) continue;
                const img = r.querySelector('img[class*="emoji"]');
                if (!img) continue;
                const cntEl = r.querySelector('[class*="reactionCount_"]');
                const emojiName = img.dataset.name || img.alt || '';
                const emojiId = img.dataset.id || '';
                let emojiImageUrl = '';
                if (INCLUDE_REACTION_EMOJI_IMAGES && img.src && img.src.startsWith('http'))
                    emojiImageUrl = getLocalFilename(img.src);
                reactions.push({
                    emoji: { id: emojiId, name: emojiName, code: emojiName,
                             isAnimated: /\.gif(\?|$)/.test(img.src || ''), imageUrl: emojiImageUrl },
                    count: cntEl ? (parseInt(cntEl.textContent.trim(), 10) || 1) : 1,
                    users: [],
                });
            }

            const embeds = [];
            for (const emb of item.querySelectorAll('article[class*="embedFull_"]')) {
                const d = extractEmbed(emb); if (d) embeds.push(d);
            }

            let type = 'Default';
            if (/^Joined the server\.?$/.test(content) || /hat den Server betreten\.?$/.test(content))
                type = 'GuildMemberJoin';
            else if (replyInfo) type = 'Reply';

            const msg = {
                id: messageId, type: type, timestamp: timestamp,
                timestampEdited: null, callEndedTimestamp: null, isPinned: false, content: content,
                author: { id: authorName, name: authorName, discriminator: '0000', nickname: authorName,
                          color: null, isBot: false, roles: [],
                          avatarUrl: avatarUrl ? getLocalFilename(avatarUrl) : '' },
                attachments: attachments, embeds: embeds, stickers: [], reactions: reactions, mentions: [], inlineEmojis: [],
            };
            if (replyInfo) msg._replyInfo = replyInfo;
            return msg;
        } catch (e) { console.error('[DEX] extract error', e); return null; }
    }

    function captureCurrentDOM() {
        let added = 0;
        for (const item of document.querySelectorAll('li[id^="chat-messages-"]')) {
            const idm = item.id.match(/^chat-messages-(\d+)-(\d+)$/);
            if (!idm || STATE.capturedIds.has(idm[2])) continue;
            const msg = extractMessage(item);
            if (msg) { STATE.messages.push(msg); STATE.capturedIds.add(msg.id); added++; }
        }
        return added;
    }

    // ------------------------------------------------------------------
    // Scrolling engine (stall-proof)
    // ------------------------------------------------------------------

    // Real OS-level wheel input via the main process; falls back to a
    // synthetic WheelEvent when the bridge is unavailable (plain browser).
    function realWheel(scroller, deltaY) {
        try {
            const r = scroller.getBoundingClientRect();
            const x = Math.round(r.left + r.width / 2);
            const y = Math.round(r.top + Math.min(r.height / 2, 250));
            if (window.dexBridge && window.dexBridge.realWheel) {
                window.dexBridge.realWheel(deltaY, x, y);
            } else {
                scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: deltaY, clientX: x, clientY: y }));
            }
        } catch (e) { /* ignore */ }
    }

    // Poll until new messages show up or the budget expires. Returns the
    // number of messages added during this wait.
    async function adaptiveWait(scroller, prevHeight, budgetMs, baselineLen) {
        const deadline = Date.now() + budgetMs;
        while (!STATE.stopped) {
            captureCurrentDOM();
            if (STATE.messages.length > baselineLen) {
                // let Discord settle a moment, then grab the rest of the batch
                await abortableSleep(300);
                captureCurrentDOM();
                return STATE.messages.length - baselineLen;
            }
            if (scroller.scrollHeight !== prevHeight) {
                await abortableSleep(300);
                captureCurrentDOM();
                return STATE.messages.length - baselineLen;
            }
            if (Date.now() >= deadline) {
                captureCurrentDOM();
                return STATE.messages.length - baselineLen;
            }
            await abortableSleep(200);
        }
        return 0;
    }

    // Short poll used by the recovery steps.
    async function waitAndCapture(ms, baselineLen) {
        const deadline = Date.now() + ms;
        while (!STATE.stopped && Date.now() < deadline) {
            await abortableSleep(300);
            captureCurrentDOM();
            if (STATE.messages.length > baselineLen) return true;
        }
        return STATE.messages.length > baselineLen;
    }

    // Jump to the very top (oldest loaded messages) and wait until Discord
    // has finished loading older history. Removes the "scroll to the oldest
    // message first" manual step of the userscript.
    // Auto-jump to the earliest message: pin the viewport at the very top of
    // the chat. Discord then keeps fetching older history until it reaches the
    // beginning of the channel/DM, which shows as a stable scroll height and
    // stable topmost message. Used at the start of every capture (unless the
    // user disables "Auto-jump to oldest message on start").
    async function jumpToOldest(scroller) {
        setStatus('Jumping to the oldest messages…');
        scroller.style.scrollBehavior = 'auto';
        let lastHeight = -1, lastCount = -1, lastTopId = '', stable = 0;
        for (let i = 0; i < 300 && !STATE.stopped; i++) {
            if (scroller.scrollTop > 50) scroller.scrollTop = 0;
            await abortableSleep(1000);
            const h = scroller.scrollHeight;
            const c = countRenderedMessages();
            const top = document.querySelector('li[id^="chat-messages-"]');
            const topId = top ? top.id : '';
            if (h === lastHeight && c === lastCount && topId === lastTopId) stable++;
            else stable = 0;
            lastHeight = h;
            lastCount = c;
            lastTopId = topId;
            setStatus(`Jumping to oldest messages… (${c} rendered)`);
            // 5 stable seconds: Discord history fetches arrive in bursts, and
            // stopping too early would miss the oldest part of the channel.
            if (stable >= 5) { setStatus('Reached the oldest messages.'); return; }
        }
        setStatus('Oldest reachable messages loaded.');
    }

    // Escalating recovery when a scroll step produced nothing:
    //   1. plain extended wait (Discord fetch lag)
    //   2. real OS-level wheel nudge (same input path as a human scroll)
    //   3. the former MANUAL fix: scroll up so the rendered range unloads,
    //      then back down  -> now fully automatic
    //   4. save progress + reload + auto-resume (repeats of the manual
    //      "export, reload, start again" workaround from the tutorial)
    async function stallRecovery(scroller, cutoffInput, baselineLen) {
        STATE.stallCount = (STATE.stallCount || 0) + 1;
        const s = STATE.settings;

        // 1) Discord might simply still be fetching — give it time.
        setStatus('No new messages — waiting for Discord to fetch…');
        if (await waitAndCapture(8000, baselineLen)) { STATE.stallCount = 0; return 'recovered'; }

        // 2) Real input nudge.
        setStatus('No new messages — sending real scroll input…');
        realWheel(scroller, Math.round(scroller.clientHeight * 0.6));
        if (await waitAndCapture(2500, baselineLen)) { STATE.stallCount = 0; return 'recovered'; }

        // 3) Unload dance (the manual fix, automated). Return to the exact
        //    position we came from - jumping to the bottom here would render
        //    the newest messages and silently skip the range in between.
        setStatus('No new messages — unloading rendered range (up/down)…');
        const restorePos = scroller.scrollTop;
        const up = Math.round(scroller.clientHeight * 1.5);
        scroller.scrollTop = Math.max(0, scroller.scrollTop - up);
        realWheel(scroller, -up);
        await abortableSleep(1500);
        captureCurrentDOM();
        scroller.scrollTop = restorePos;
        realWheel(scroller, up);
        if (await waitAndCapture(5000, baselineLen)) { STATE.stallCount = 0; return 'recovered'; }

        // A channel that never rendered a single message element (rules /
        // intro cards, voice-only, empty channels) will look the same after
        // every reload — don't burn the whole reload budget on it.
        if (STATE.messages.length === 0 && !STATE.channelLatestId && STATE.stallReloadsNoProgress >= 1) {
            setStatus('Channel renders no messages at all — giving up on it.');
            STATE.stopped = true;
            return 'giveup';
        }

        // 4) Reload cycle.
        if (STATE.stallCount < (s.stallRetriesBeforeReload || 3)) return 'stalled';

        if (!s.autoReloadOnStall) {
            setStatus('Stalled repeatedly. Scroll manually in the browser panel, then press Start again.');
            STATE.stopped = true;
            return 'giveup';
        }
        if (STATE.reloadCycles >= (s.maxReloadCycles || 4)) {
            setStatus('Auto-reload limit reached — manual intervention needed.');
            STATE.stopped = true;
            return 'giveup';
        }
        STATE.reloadCycles++;
        if (STATE.messages.length > (STATE.lastProgressLen || 0)) {
            STATE.lastProgressLen = STATE.messages.length;
            STATE.stallReloadsNoProgress = 0;
        } else if (++STATE.stallReloadsNoProgress >= 3) {
            setStatus('No progress across reloads — stopping for manual intervention.');
            STATE.stopped = true;
            return 'giveup';
        }
        setStatus(`Stall persists — saving progress and reloading (cycle ${STATE.reloadCycles}/${s.maxReloadCycles || 4})…`);
        saveStateToStorage(cutoffInput);
        // Never lose captured messages to a reload: the localStorage resume
        // state can silently fail (quota) on large captures, so write the full
        // JSON + media list to the output folder first — the automated version
        // of the tutorial's "Export JSON + Media, reload, start again".
        try {
            setStatus('Safety export before reload…');
            await exportAll();
        } catch (e) {
            console.error('[DEX] safety export failed', e);
            console.error('[DEX] safety export failed before reload:', e);
        }
        await abortableSleep(1500 + Math.min(20000, 4000 * STATE.reloadCycles));
        location.reload();
        return 'reloaded';
    }

    // ---------- Capture loop ----------
    async function captureAll(isResuming = false) {
        STATE.running = true;
        STATE.stopped = false;
        STATE.stallCount = 0;
        pushState();

        if (!isResuming) {
            STATE.messages = []; STATE.capturedIds = new Set();
            STATE.urlToFilename = new Map(); STATE.usedFilenames = new Set();
            STATE.reloadCycles = 0;
            STATE.stallReloadsNoProgress = 0;
            STATE.lastProgressLen = 0;
        }

        try {
            const info = getChannelInfo();
            if (!info) { setStatus('Error: not in a channel'); return; }
            STATE.channelInfo = info;
            STATE.jsonFilename = buildJsonFilename(info);
            STATE.mediaFolderName = STATE.jsonFilename + '_Files';
            pushState();

            const cutoffInput = STATE.settings.cutoff || '';
            const cutoffTime = cutoffInput ? new Date(cutoffInput + 'T23:59:59.999').getTime() : Infinity;

            const initialScroller = getScroller();
            if (!initialScroller) {
                // Server crawl: this channel never rendered a message list
                // (e.g. voice-only) — skip it and move on to the next one.
                if (continueServerCrawlSkip()) return;
                setStatus('Error: scroller not found');
                return;
            }
            const prevBehavior = initialScroller.style.scrollBehavior;
            initialScroller.style.scrollBehavior = 'auto';

            if (!(await abortableSleep(isResuming ? 3000 : 800))) return;

            // Record the channel's newest message NOW — in the usual case the
            // user just opened the channel, so the viewport is at the bottom
            // and the bottom-most rendered message IS the newest one. This is
            // the reference for the "everything fetched" completion check.
            STATE.channelLatestId = '';
            {
                const s0 = initialScroller;
                if (s0.scrollHeight - (s0.scrollTop + s0.clientHeight) <= 120) {
                    s0.scrollTop = s0.scrollHeight;
                    await abortableSleep(1000);
                    captureCurrentDOM();
                    const lid = lastRenderedMessageId();
                    if (lid) STATE.channelLatestId = lid;
                }
            }

            // After an SPA channel switch Discord may briefly show a skeleton
            // (scroller present, zero messages). Wait up to ~10s for the first
            // message elements to mount — otherwise an empty-looking start
            // would push the capture into the stall machinery and (worse) a
            // reload cycle for every single channel.
            for (let i = 0; i < 10 && !STATE.stopped; i++) {
                captureCurrentDOM();
                if (STATE.messages.length > 0) break;
                if (lastRenderedMessageId()) break;
                await abortableSleep(1000);
            }
            if (!STATE.channelLatestId && !STATE.stopped) {
                initialScroller.scrollTop = initialScroller.scrollHeight;
                await abortableSleep(600);
                captureCurrentDOM();
                const lid0 = lastRenderedMessageId();
                if (lid0) STATE.channelLatestId = lid0;
            }

            if (!isResuming && STATE.settings.autoJumpToOldest) {
                await jumpToOldest(initialScroller);
                if (STATE.stopped) return;
            }

            setStatus('Capturing current view…');
            const initialAdded = captureCurrentDOM();

            if (isResuming && initialAdded === 0) {
                setStatus('Resume failed: no new messages at jump point.');
                if (!(await abortableSleep(3000))) return;
                const retryAdded = captureCurrentDOM();
                if (retryAdded === 0) {
                    setStatus('Resume failed. Scroll to the last captured message and press Start.');
                    pushState();
                    return;
                }
            }

            updateCount();

            let iter = 0;

            while (!STATE.stopped && iter < MAX_ITERATIONS) {
                iter++;

                if (STATE.messages.length > 0 && STATE.messages.length % SAVE_INTERVAL === 0) {
                    saveStateToStorage(cutoffInput);
                }

                if (STATE.messages.length > 0) {
                    const newest = STATE.messages[STATE.messages.length - 1];
                    const ts = new Date(newest.timestamp).getTime();
                    if (!isNaN(ts) && ts > cutoffTime) {
                        setStatus(`Reached cutoff date (${cutoffInput}). Stopping…`);
                        break;
                    }
                }

                const scroller = getScroller();
                if (!scroller) { setStatus('Lost chat container. Stopping.'); break; }
                scroller.style.scrollBehavior = 'auto';

                const baselineLen = STATE.messages.length;
                const prevHeight = scroller.scrollHeight;
                scroller.scrollTop = Math.min(
                    scroller.scrollHeight,
                    scroller.scrollTop + scroller.clientHeight * STATE.settings.scrollFraction
                );

                const budget = (STATE.settings.delayMinMs || 1000) +
                               Math.random() * Math.max(0, (STATE.settings.delayMaxMs || 3000) - (STATE.settings.delayMinMs || 1000));
                const added = await adaptiveWait(scroller, prevHeight, budget, baselineLen);
                updateCount();

                if (added > 0) {
                    STATE.stallCount = 0;
                    setStatus(`Scrolling down… (${STATE.messages.length} captured)`);
                    continue;
                }

                // Nothing new after a full wait. Possible reasons:
                //   a) the viewport is at the bottom of the chat (the list ends
                //      with a 40px spacer, so allow for drift) -> complete;
                //   b) the channel's newest message is already captured
                //      (recorded at start) -> complete;
                //   c) Discord is genuinely stuck mid-history -> recovery.
                const gap = scroller.scrollHeight - (scroller.scrollTop + scroller.clientHeight);
                if (gap <= 120) {
                    scroller.scrollTop = scroller.scrollHeight; // anchor at the true bottom
                    await abortableSleep(1200);
                    captureCurrentDOM();
                    const lid = lastRenderedMessageId();
                    if (lid) STATE.channelLatestId = lid;
                    if (!(await waitAndCapture(4000, baselineLen))) {
                        setStatus('Reached the newest message — capture complete.');
                        break;
                    }
                    STATE.stallCount = 0;
                    setStatus(`Scrolling down… (${STATE.messages.length} captured)`);
                    continue;
                }

                if (STATE.channelLatestId) {
                    const nc = newestCapturedId();
                    if (nc && BigInt(nc) >= BigInt(STATE.channelLatestId)) {
                        setStatus(`All messages fetched (${STATE.messages.length}) — capture complete.`);
                        break;
                    }
                }

                const outcome = await stallRecovery(scroller, cutoffInput, baselineLen);
                if (outcome === 'reloaded') return;
                if (outcome === 'giveup' || STATE.stopped) break;
            }

            const finalScroller = getScroller();
            if (finalScroller) finalScroller.style.scrollBehavior = prevBehavior;

            if (cutoffInput) {
                STATE.messages = STATE.messages.filter(m => {
                    const ts = new Date(m.timestamp).getTime();
                    return isNaN(ts) || ts <= cutoffTime;
                });
            }

            setStatus('Resolving replies…');
            resolveReplies();
            STATE.messages.sort((a, b) =>
                (a.timestamp ? new Date(a.timestamp).getTime() : 0) -
                (b.timestamp ? new Date(b.timestamp).getTime() : 0));

            if (!STATE.forumCrawl) clearStateFromStorage();
            if (!STATE.stopped) {
                // Capture ran to the end (or hit the cutoff date) — export
                // immediately so nothing can be lost afterwards.
                setStatus('Capture complete — exporting…');
                await exportAll();
                // Whole-server export: move on to the next channel.
                await maybeServerCrawlAdvance();
            } else {
                // Stopped or recovery exhausted. Inside a server crawl the
                // channel is as captured as it will get: mark it done and
                // keep the crawl moving instead of freezing the whole export.
                const sc = readServerCrawl();
                if (sc && !sc.paused && !STATE.forumCrawl) {
                    STATE.stopped = false;
                    clearStateFromStorage();
                    if (STATE.messages.length > 0) {
                        setStatus('Recovery exhausted — exporting what was captured, next channel…');
                        await exportAll();
                    } else {
                        setStatus('Channel yields 0 messages — skipping to next channel…');
                    }
                    await maybeServerCrawlAdvance();
                } else {
                    setStatus(`Done: ${STATE.messages.length} messages captured (stopped)`);
                    pushState();
                }
            }
        } catch (e) {
            console.error('[DEX]', e);
            setStatus('Error: ' + e.message);
        } finally {
            STATE.running = false;
            pushState();
        }
    }

    function resolveReplies() {
        const byAuthor = new Map();
        for (const m of STATE.messages) {
            const k = m.author.nickname || m.author.name;
            if (!byAuthor.has(k)) byAuthor.set(k, []);
            byAuthor.get(k).push(m);
        }
        for (const arr of byAuthor.values()) arr.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
        for (const m of STATE.messages) {
            if (!m._replyInfo) continue;
            const { author, content } = m._replyInfo;
            delete m._replyInfo;
            const t = new Date(m.timestamp).getTime();
            const cands = (byAuthor.get(author) || []).filter(c => new Date(c.timestamp).getTime() < t);
            let match = null;
            if (content) {
                for (let i = cands.length - 1; i >= 0; i--) {
                    const c = cands[i]; const cc = (c.content || '').trim();
                    if (!cc) continue;
                    if (cc === content || cc.startsWith(content) || content.startsWith(cc)) { match = c; break; }
                }
            }
            if (!match && cands.length) match = cands[cands.length - 1];
            m.reference = { messageId: match ? match.id : `UNKNOWN_${author}`,
                            channelId: STATE.channelInfo.channelId,
                            guildId: STATE.channelInfo.isDM ? null : STATE.channelInfo.guildId };
        }
    }

    // ---------- Export ----------
    function buildHeaderJson() {
        const info = STATE.channelInfo;
        return {
            guild: { id: info.isDM ? '0' : info.guildId,
                     name: info.isDM ? 'Direct Messages' : (info.guildName || ''), iconUrl: '' },
            channel: {
                id: info.channelId,
                type: info.isThread ? 'GuildPublicThread' : (info.isDM ? 'DirectTextChat' : 'GuildTextChat'),
                categoryId: null,
                category: info.isThread ? (info.parentChannelName || null) : null,
                name: info.channelName || '',
                topic: null,
            },
            dateRange: { after: null, before: null },
            exportedAt: new Date().toISOString(),
        };
    }
    function indentLines(str, spaces) {
        const pad = ' '.repeat(spaces);
        return str.split('\n').map((l, i) => i === 0 ? l : pad + l).join('\n');
    }
    function download(name, content, mime) {
        const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = name;
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
    async function exportJsonBlob() {
        setStatus('Building JSON…');
        const header = buildHeaderJson();
        const parts = [];
        let prefix = '{\n';
        for (const k of ['guild', 'channel', 'dateRange', 'exportedAt']) {
            const v = JSON.stringify(header[k], null, 2);
            prefix += `  "${k}": ${indentLines(v, 2)},\n`;
        }
        prefix += '  "messages": [';
        parts.push(prefix);
        const total = STATE.messages.length;
        const BATCH = 1000;
        for (let i = 0; i < total; i += BATCH) {
            let batch = '';
            for (let j = i; j < Math.min(i + BATCH, total); j++) {
                const json = JSON.stringify(STATE.messages[j], null, 2);
                batch += (j === 0 ? '\n    ' : ',\n    ') + indentLines(json, 4);
            }
            parts.push(batch);
            setStatus(`Building JSON… ${Math.min(i + BATCH, total).toLocaleString()}/${total.toLocaleString()}`);
            await sleep(0);
        }
        parts.push('\n  ],\n');
        parts.push(`  "messageCount": ${total}\n`);
        parts.push('}\n');
        setStatus('Saving file…');
        await sleep(50);
        download(STATE.jsonFilename, new Blob(parts, { type: 'application/json' }), 'application/json');
    }
    async function exportJsonSplit() {
        const total = STATE.messages.length;
        const parts = Math.ceil(total / SPLIT_PART_SIZE);
        const baseName = STATE.jsonFilename.replace(/\.json$/, '');
        const header = buildHeaderJson();
        for (let p = 0; p < parts; p++) {
            const start = p * SPLIT_PART_SIZE;
            const end = Math.min(start + SPLIT_PART_SIZE, total);
            setStatus(`Saving part ${p + 1}/${parts} (${end - start} msgs)…`);
            const chunk = {
                ...header,
                messages: STATE.messages.slice(start, end),
                messageCount: end - start,
                partNumber: p + 1,
                totalParts: parts,
                totalMessageCount: total,
            };
            const filename = `${baseName}_part${String(p + 1).padStart(3, '0')}of${String(parts).padStart(3, '0')}.json`;
            download(filename, JSON.stringify(chunk, null, 2), 'application/json');
            await sleep(800);
        }
        setStatus(`Split export done: ${parts} files`);
    }
    function buildMediaList() {
        const lines = [
            '# Media files for: ' + STATE.jsonFilename,
            '# Save each file into folder: ' + STATE.mediaFolderName,
            '# Format: <filename>\t<url>', '',
        ];
        const entries = Array.from(STATE.urlToFilename.entries())
            .filter(([url, fn]) => url && fn && url.startsWith('http'))
            .sort((a, b) => a[1].localeCompare(b[1]));
        for (const [url, fn] of entries) lines.push(fn + '\t' + url);
        return lines.join('\n');
    }
    async function exportAll() {
        if (!STATE.channelInfo) { setStatus('Nothing to export yet'); return; }
        if (STATE.messages.length === 0) { setStatus('Nothing to export'); return; }
        try {
            const needsSplit = STATE.messages.length > SINGLE_FILE_MAX_MESSAGES;
            if (needsSplit) await exportJsonSplit();
            else await exportJsonBlob();
            await sleep(500);
            setStatus('Saving media list…');
            const mediaName = STATE.jsonFilename.replace(/\.json$/, '') + '_media.txt';
            download(mediaName, buildMediaList(), 'text/plain');
            setStatus(needsSplit
                ? `Done: ${Math.ceil(STATE.messages.length / SPLIT_PART_SIZE)} parts + media list saved to output folder.`
                : 'Done: JSON + media list saved to output folder.');
        } catch (e) {
            console.error('[DEX] export error', e);
            setStatus('Export error: ' + e.message);
        }
        pushState();
    }

    // ---------- Forum capture ----------
    async function forumFlow() {
        const info = getForumInfo();
        if (!info) { setStatus('Error: not in a forum'); return; }

        // Mark the whole flow (overview load + thread crawl) as active so the
        // renderer and the server-crawl watchdog don't double-start it.
        STATE.running = true;
        pushState();

        let crawl = readCrawl(info.forumId);

        if (!crawl || !crawl.overviewDone) {
            setStatus('Loading all threads…');
            await loadAllThreadsInOverview();
            if (STATE.stopped) { STATE.running = false; pushState(); setStatus('Stopped during thread loading.'); return; }

            setStatus('Extracting thread list…');
            const threads = extractThreadsFromOverview();
            if (threads.length === 0) {
                // Server crawl: an empty forum can't be captured — skip it.
                if (continueServerCrawlSkip()) return;
                setStatus('No threads found. Scroll the thread list first, then try again.');
                return;
            }

            setStatus(`Exporting forum overview (${threads.length} threads)…`);
            await exportForumOverview(info, threads);
            if (STATE.stopped) { setStatus('Stopped after overview export.'); return; }

            crawl = {
                guildId: info.guildId,
                forumId: info.forumId,
                forumName: info.forumName,
                guildName: info.guildName,
                threads: threads,
                currentIndex: 0,
                cutoff: STATE.settings.cutoff || '',
                overviewDone: true,
                startedAt: new Date().toISOString(),
            };
            gmSet(FORUM_STATE_KEY, JSON.stringify(crawl));
            clearStateFromStorage();

            if (!STATE.settings.autoContinueForum) {
                setStatus(`Overview saved (${threads.length} threads). Press Start to capture each thread.`);
                pushState();
                return;
            }
        }

        if (crawl.currentIndex >= crawl.threads.length) {
            setStatus('All threads already captured.');
            gmDel(FORUM_STATE_KEY);
            pushState();
            return;
        }

        const next = crawl.threads[crawl.currentIndex];
        const threadName = next.name || next.title || next.id;
        setStatus(`Opening thread ${crawl.currentIndex + 1}/${crawl.threads.length}: ${threadName}`);
        await abortableSleep(1200);
        spaNavigate(next.url);
    }

    async function continueForumCrawl(crawl) {
        STATE.forumCrawl = true;
        pushState();

        const thread = crawl.threads[crawl.currentIndex];
        const threadName = (thread && (thread.name || thread.title)) || 'thread';
        setStatus(`Capturing ${threadName}…`);
        if (!(await abortableSleep(1500))) return;

        await captureAll(false);

        if (STATE.stopped) {
            setStatus('Stopped. Press Start to resume the forum crawl.');
            pushState();
            return;
        }

        if (STATE.messages.length > 0) {
            setStatus('Exporting thread…');
            try {
                await exportJsonBlob();
                await sleep(600);
                const mediaName = STATE.jsonFilename.replace(/\.json$/, '') + '_media.txt';
                download(mediaName, buildMediaList(), 'text/plain');
                await sleep(600);
            } catch (e) {
                console.error('[DEX] thread export error', e);
            }
        } else {
            setStatus('Thread empty — skipping.');
        }

        crawl.currentIndex++;
        gmSet(FORUM_STATE_KEY, JSON.stringify(crawl));

        await sleep(2500);
        if (STATE.stopped) {
            setStatus('Stopped. Press Start to resume the forum crawl.');
            pushState();
            return;
        }

        if (crawl.currentIndex < crawl.threads.length) {
            const next = crawl.threads[crawl.currentIndex];
            const nextName = next.name || next.title || 'thread';
            setStatus(`Next thread ${crawl.currentIndex + 1}/${crawl.threads.length}: ${nextName}`);
            await sleep(900);
            spaNavigate(next.url);
        } else {
            setStatus(`Forum capture complete: ${crawl.threads.length} threads.`);
            gmDel(FORUM_STATE_KEY);
            STATE.forumCrawl = false;
            pushState();
        }
    }

    // ---------- Whole-server export ----------
    // Captures every channel listed in the current server's sidebar, one
    // after another. The crawl state lives in localStorage and is re-entered
    // from init() on every page load (navigation destroys the JS context).
    const SERVER_CRAWL_KEY = 'dex_server_crawl';

    function readServerCrawl() {
        const s = gmGet(SERVER_CRAWL_KEY, null);
        if (!s) return null;
        try { return JSON.parse(s); } catch (e) { return null; }
    }
    function writeServerCrawl(sc) { gmSet(SERVER_CRAWL_KEY, JSON.stringify(sc)); }
    function clearServerCrawl() { gmDel(SERVER_CRAWL_KEY); }

    // All channel links of the current guild, in sidebar order. The channel
    // sidebar is VIRTUALIZED (only visible rows exist in the DOM), so expand
    // all collapsed categories and sweep the list from top to bottom.
    async function enumerateServerChannels(guildId) {
        const seen = new Set();
        const out = [];
        const re = new RegExp('^(?:https?:\\/\\/discord\\.com)?\\/channels\\/' + guildId + '\\/(\\d+)$');
        const scroller = document.getElementById('channels');
        const scope = scroller || document;
        const grab = () => {
            for (const a of scope.querySelectorAll('a[href]')) {
                const m = re.exec(a.getAttribute('href') || '');
                if (!m) continue;
                const id = m[1];
                if (seen.has(id)) continue;
                seen.add(id);
                const name = (a.textContent || '').trim().replace(/^#/, '') || id;
                out.push({ id: id, name: name, url: 'https://discord.com/channels/' + guildId + '/' + id });
            }
        };
        // Expand collapsed category headers so their channels render.
        const expandCategories = () => {
            for (const btn of scope.querySelectorAll('[role="button"][aria-expanded="false"]')) {
                if (!/^channels___\d+$/.test(btn.getAttribute('data-list-item-id') || '')) continue;
                try { btn.click(); } catch (e) { /* ignore */ }
            }
        };
        if (!scroller) { grab(); return out; }

        scroller.scrollTop = 0;
        await sleep(400);
        expandCategories();
        await sleep(400);
        grab();
        let lastHeight = -1;
        for (let i = 0; i < 80; i++) {
            scroller.scrollTop = Math.min(
                scroller.scrollHeight,
                scroller.scrollTop + Math.max(200, scroller.clientHeight * 0.8)
            );
            await sleep(300);
            expandCategories();
            grab();
            const atBottom = scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 2;
            if (atBottom) {
                if (scroller.scrollHeight === lastHeight) break; // stable -> done
                lastHeight = scroller.scrollHeight;
            }
        }
        scroller.scrollTop = 0;
        await sleep(250);
        return out;
    }

    function currentChannelIdFromUrl() {
        const m = /\/channels\/(?:@me|\d+)\/(\d+)(?:\/(\d+))?/.exec(location.href);
        return m ? { channelId: m[1], threadId: m[2] || '' } : null;
    }

    async function startServerExport() {
        if (STATE.running) { setStatus('Capture already running.'); return 'busy'; }
        const existing = readServerCrawl();
        if (existing && !existing.paused) {
            const expected = existing.channels && existing.channels[existing.idx];
            setStatus(`Server export already running at "${(expected && expected.name) || '?'}" ` +
                      `(${existing.idx + 1}/${existing.channels.length}) — cancel it first to restart.`);
            return 'active';
        }
        const info = getChannelInfo();
        if (!info || info.isDM || !info.guildId || info.guildId === '0') {
            setStatus('Open any channel of the server you want to export first.');
            return 'no-guild';
        }
        setStatus('Enumerating channels (expanding categories, sweeping the sidebar)…');
        pushState();
        const channels = await enumerateServerChannels(info.guildId);
        if (channels.length === 0) {
            setStatus('No channel links found — scroll the channel list once and try again.');
            return 'no-channels';
        }
        writeServerCrawl({
            guildId: info.guildId,
            guildName: info.guildName || info.guildId,
            channels: channels,
            idx: 0,
            started: false,
            armAt: 0,
            navigateAt: 0,
            paused: false,
            done: [],
            skipped: [],
            startedAt: new Date().toISOString(),
        });
        STATE.stopped = false;
        setStatus(`Server export: ${channels.length} channels — starting with "${channels[0].name}"…`);
        pushState();
        setTimeout(() => { spaNavigate(channels[0].url); }, 1200);
        return 'ok';
    }

    function cancelServerExport() {
        if (!readServerCrawl()) { setStatus('No server export running.'); return 'none'; }
        clearServerCrawl();
        setStatus('Server export cancelled.');
        pushState();
        return 'ok';
    }

    // Advance to the next server-crawl channel. Self-guarding: only advances
    // when the current page really is the channel the crawl expects, so it is
    // safe to call from both the capture tail and the init hook.
    async function maybeServerCrawlAdvance() {
        const sc = readServerCrawl();
        if (!sc) return false;
        const expected = sc.channels[sc.idx];
        if (!expected) { clearServerCrawl(); return false; }
        const cur = currentChannelIdFromUrl();
        if (!cur || cur.channelId !== expected.id) return false;

        if (STATE.forumCrawl) return false;
        {
            // Forum channels advance once their thread crawl is finished —
            // the watchdog / thread handoff call this from the finished
            // overview or last thread. A pending forum crawl blocks advancing.
            const fi = getForumInfo();
            const forumState = fi ? readCrawl(fi.forumId) : null;
            if (isForumOverview() && forumState) return false;
        }

        sc.done.push({ id: expected.id, name: expected.name, count: STATE.messages.length });
        sc.idx++;
        sc.started = false;
        sc.armAt = 0;
        sc.navigateAt = 0;
        sc.forumKicked = '';
        if (sc.idx >= sc.channels.length) {
            clearServerCrawl();
            setStatus(`Server export complete: ${sc.done.length} channels captured` +
                      (sc.skipped.length ? `, ${sc.skipped.length} skipped` : '') + '.');
            pushState();
            return true;
        }
        writeServerCrawl(sc);
        if (sc.paused) {
            setStatus('Server export paused — press Start Capture to continue.');
            pushState();
            return true;
        }
        const next = sc.channels[sc.idx];
        setStatus(`Server export: channel ${sc.idx + 1}/${sc.channels.length} — "${next.name}"…`);
        pushState();
        await abortableSleep(2500);
        if (STATE.stopped) { setStatus('Stopped. Server export paused — press Start to continue.'); pushState(); return true; }
        spaNavigate(next.url);
        return true;
    }

    // Skip a channel that never turned into a capturable view (e.g. empty
    // voice channel) — called when init's loading-retry attempts run out.
    function continueServerCrawlSkip() {
        const sc = readServerCrawl();
        if (!sc) return false;
        const expected = sc.channels[sc.idx];
        const cur = currentChannelIdFromUrl();
        if (!expected || !cur || cur.channelId !== expected.id || cur.threadId) return false;
        sc.skipped.push({ id: expected.id, name: expected.name });
        sc.idx++;
        sc.started = false;
        sc.armAt = 0;
        sc.navigateAt = 0;
        sc.forumKicked = '';
        if (sc.idx >= sc.channels.length) {
            clearServerCrawl();
            setStatus(`Server export complete: ${sc.done.length} captured, ${sc.skipped.length} skipped.`);
            pushState();
            return true;
        }
        writeServerCrawl(sc);
        const next = sc.channels[sc.idx];
        setStatus(`Channel skipped (not capturable). Next: ${next.name} (${sc.idx + 1}/${sc.channels.length})…`);
        setTimeout(() => { spaNavigate(next.url); }, 1500);
        return true;
    }

    // init() hook: while a server crawl is active, the crawl owns navigation.
    // A saved resume state pointing at a DIFFERENT channel is stale (left over
    // from an earlier manual run) and would hijack the crawl — drop it. The
    // crawl itself is driven by serverCrawlWatchdog() below, so page reloads
    // can never stall it.
    function continueServerCrawl() {
        const sc = readServerCrawl();
        if (!sc) return false;
        const savedStr = gmGet('dex_saved_state', null);
        if (savedStr) {
            try {
                const saved = JSON.parse(savedStr);
                const cur = location.href.split('?')[0].split('#')[0];
                if (saved.channelUrl && saved.channelUrl.split('?')[0].split('#')[0] !== cur) {
                    console.log('[DEX] Server crawl: dropping stale resume state for', saved.channelUrl);
                    clearStateFromStorage();
                    return false;
                }
            } catch (e) { clearStateFromStorage(); return false; }
            // A saved state for THIS channel survived — auto-resume will take
            // over in ~3s. Keep the watchdog waiting until it had its chance.
            if (sc.started && !sc.paused) {
                sc.armAt = Math.max(sc.armAt || 0, Date.now() + 8000);
                writeServerCrawl(sc);
            }
        }
        return false;
    }

    // Watchdog: drives the whole-server export tick by tick. State lives in
    // localStorage, so this survives page reloads: whatever happens (stall
    // reload, dead capture, failed navigation), within seconds the crawl is
    // either capturing, navigating to the next channel, or done. It never
    // fights an active capture and stays idle while the user paused it.
    function serverCrawlWatchdog() {
        const sc = readServerCrawl();
        if (!sc || sc.paused) return;
        const expected = sc.channels && sc.channels[sc.idx];
        if (!expected) { clearServerCrawl(); return; }
        if (STATE.running || STATE.stopped) return;
        const cur = currentChannelIdFromUrl();

        if (cur && cur.channelId === expected.id && !cur.threadId) {
            if (isForumOverview()) {
                if (sc.forumKicked === expected.id) {
                    // Forum flow already ran for this channel and we are back
                    // on its overview with no thread crawl pending -> done.
                    maybeServerCrawlAdvance();
                    return;
                }
                if (Date.now() < (sc.armAt || 0)) return;
                // Kick forumFlow once; it sets STATE.running for its whole
                // duration (overview load + thread crawl) and navigates to
                // the threads itself — the thread branch below takes over.
                sc.forumKicked = expected.id;
                sc.armAt = Date.now() + 45000;
                writeServerCrawl(sc);
                STATE.settings.autoContinueForum = true; // crawl implies automation
                console.log('[DEX] Server crawl: starting forum flow for', expected.name || expected.id);
                runStart();
                return;
            }
            if (!sc.started) {
                sc.started = true;
                sc.armAt = Date.now() + 2500;
                writeServerCrawl(sc);
                setStatus(`Server export ${sc.idx + 1}/${sc.channels.length}: "${expected.name}"`);
                pushState();
                return;
            }
            if (Date.now() < (sc.armAt || 0)) return;
            sc.armAt = Date.now() + 45000; // don't re-fire while a capture spins up
            writeServerCrawl(sc);
            console.log('[DEX] Server crawl: capturing channel', expected.name || expected.id);
            runStart();
            return;
        }
        if (cur && cur.threadId && cur.channelId === expected.id) {
            const fi = getForumInfo();
            if (!fi || !readCrawl(fi.forumId)) maybeServerCrawlAdvance(); // forum finished
            return; // forum thread crawl still running — leave it alone
        }

        // We are somewhere else entirely -> go to the expected channel.
        if (Date.now() < (sc.navigateAt || 0)) return;
        sc.navigateAt = Date.now() + 6000;
        writeServerCrawl(sc);
        console.log('[DEX] Server crawl: navigating to', expected.name || expected.id);
        spaNavigate(expected.url);
    }
    setInterval(() => { try { serverCrawlWatchdog(); } catch (e) { console.error('[DEX] crawl watchdog', e); } }, 1000);

    // ---------- Public API (driven by the app's left pane) ----------
    function applySettings(opts) {
        if (!opts || typeof opts !== 'object') return STATE.settings;
        const keys = Object.keys(DEFAULT_SETTINGS);
        for (const k of keys) {
            if (opts[k] !== undefined && opts[k] !== null) {
                if (typeof DEFAULT_SETTINGS[k] === 'number') {
                    const n = Number(opts[k]);
                    if (!isNaN(n)) STATE.settings[k] = n;
                } else {
                    STATE.settings[k] = opts[k];
                }
            }
        }
        if (STATE.settings.delayMaxMs < STATE.settings.delayMinMs) {
            STATE.settings.delayMaxMs = STATE.settings.delayMinMs;
        }
        return STATE.settings;
    }

    async function runStart() {
        STATE.stopped = false;
        STATE.stallCount = 0;
        STATE.lastProgressLen = 0;
        {
            // Manual (re)start resumes a paused server export.
            const sc = readServerCrawl();
            if (sc && sc.paused) { sc.paused = false; writeServerCrawl(sc); }
        }
        try {
            if (isForumOverview()) {
                await forumFlow();
            } else {
                const info = getChannelInfo();
                if (!info) { setStatus('Error: not in a channel or DM'); pushState(); return; }
                await captureAll(false);
            }
        } catch (e) {
            console.error('[DEX]', e);
            setStatus('Error: ' + e.message);
        } finally {
            STATE.running = false;
            pushState();
        }
    }

    window.__dexEngine = {
        start(opts) {
            if (STATE.running) return 'busy';
            applySettings(opts);
            runStart();
            return 'ok';
        },
        stop() {
            STATE.stopped = true;
            setStatus('Stopping…');
            // Pause a running server export so it does not auto-resume.
            const sc = readServerCrawl();
            if (sc && !sc.paused) { sc.paused = true; writeServerCrawl(sc); }
            return 'ok';
        },
        clear() {
            if (STATE.running) return 'busy';
            STATE.messages = []; STATE.capturedIds = new Set();
            STATE.urlToFilename = new Map(); STATE.usedFilenames = new Set();
            STATE.channelInfo = null; STATE.jsonFilename = ''; STATE.mediaFolderName = '';
            STATE.forumCrawl = false;
            clearStateFromStorage();
            gmDel(FORUM_STATE_KEY);
            updateCount();
            setStatus('Cleared');
            pushState();
            return 'ok';
        },
        exportNow() {
            if (STATE.running) return 'busy';
            exportAll();
            return 'ok';
        },
        startServerExport() {
            return startServerExport();
        },
        cancelServerExport() {
            return cancelServerExport();
        },
        setSettings(opts) {
            applySettings(opts);
            return 'ok';
        },
        getState() {
            return publicState();
        },
    };

    // ---------- Init ----------
    function init() {
        __dexInitAttempts++;

        const forumView = isForumOverview();
        const chatReady = !!document.querySelector('[data-list-id="chat-messages"]');

        if (!forumView && !chatReady) {
            if (isProbablyEmptyForum()) {
                console.log('[DEX] No forum list and no chat container — treating as empty forum');
                __dexInitAttempts = 0;
                pushState({ mode: 'forum' });
                return;
            }
            if (__dexInitAttempts <= 15) {
                pushState({ mode: /\/login/.test(location.pathname) ? 'login' : 'loading' });
                setTimeout(init, 2000);
            } else {
                pushState({ mode: 'unknown' });
                // Server crawl: the page never became a capturable view —
                // mark the channel as skipped and move on.
                continueServerCrawlSkip();
            }
            return;
        }

        __dexInitAttempts = 0;
        pushState();

        // 0) Whole-server export crawl in progress?
        if (continueServerCrawl()) return;

        // 1) Pending forum crawl → auto-continue when URL matches expected thread
        const fi = getForumInfo();
        if (fi) {
            const crawl = readCrawl(fi.forumId);
            if (crawl && crawl.overviewDone && crawl.threads[crawl.currentIndex]) {
                const expected = crawl.threads[crawl.currentIndex];
                const currentUrl = location.href.split('?')[0].split('#')[0];
                const threadBase = expected.url.split('?')[0].split('#')[0];
                if (currentUrl === threadBase || currentUrl.startsWith(threadBase + '/')) {
                    console.log('[DEX] Continuing forum crawl:', expected.name || expected.id);
                    continueForumCrawl(crawl);
                    return;
                }
            }
        }

        // 2) Auto-resume after a stall reload (or app restart mid-run)
        const savedStr = gmGet('dex_saved_state', null);
        if (savedStr) {
            try {
                const saved = JSON.parse(savedStr);
                const currentUrl = location.href.split('?')[0].split('#')[0];
                if (saved.channelUrl && currentUrl !== saved.channelUrl) {
                    console.log('[DEX] Auto-resuming: navigating to', saved.channelUrl);
                    spaNavigate(saved.channelUrl);
                    return;
                }
                console.log(`[DEX] Restoring ${saved.messages.length} captured messages…`);
                STATE.messages = saved.messages;
                STATE.capturedIds = new Set(saved.capturedIds);
                STATE.urlToFilename = new Map(saved.urlToFilename);
                STATE.usedFilenames = new Set(saved.usedFilenames);
                STATE.reloadCycles = saved.reloadCycles || 0;
                STATE.stallReloadsNoProgress = saved.stallReloadsNoProgress || 0;
                STATE.lastProgressLen = saved.lastProgressLen || saved.messages.length;

                const info = getChannelInfo();
                STATE.channelInfo = info;
                STATE.jsonFilename = buildJsonFilename(info);
                STATE.mediaFolderName = STATE.jsonFilename + '_Files';
                if (saved.cutoff) STATE.settings.cutoff = saved.cutoff;

                updateCount();
                pushState();

                if (!STATE.settings.autoResume) {
                    setStatus('Saved session found — auto-resume is disabled. Press Start to continue.');
                    return;
                }

                setTimeout(async () => {
                    if (!(await jumpToLastMessage(saved))) return;
                    setStatus('Auto-resuming capture…');
                    await captureAll(true);
                    pushState();
                }, 3000);
                return;
            } catch (e) {
                console.error('[DEX] Failed to parse saved state', e);
                clearStateFromStorage();
            }
        }

        console.log('[DEX] Discord Channel Exporter engine ready');
    }

    async function jumpToLastMessage(saved) {
        if (!saved.lastMessageId) return true;
        const el = document.getElementById(`message-content-${saved.lastMessageId}`)
                || document.getElementById(`chat-messages-${saved.channelInfo?.channelId}-${saved.lastMessageId}`);
        if (el) {
            el.scrollIntoView({ behavior: 'instant', block: 'center' });
            await abortableSleep(1500);
        }
        return !STATE.stopped;
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => setTimeout(init, 2000));
    } else { setTimeout(init, 2000); }
})();

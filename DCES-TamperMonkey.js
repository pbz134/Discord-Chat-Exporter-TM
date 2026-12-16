// ==UserScript==
// @name         Discord Channel Exporter
// @namespace    https://github.com/local/discord-exporter
// @version      2.3.0
// @description  Capture Discord messages (channels, DMs, threads, forums) and export as JSON + media list
// @match        https://discord.com/channels/*
// @run-at       document-idle
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// ==/UserScript==

(function () {
    'use strict';
    if (window.__DEX_LOADED__) return;
    window.__DEX_LOADED__ = true;

    // ---------- Configuration ----------
    const TOP_WAIT_MS       = 2500;
    const MAX_ITERATIONS    = 2000;
    const SCROLL_FRACTION   = 0.8;
    const DELAY_MIN_MS      = 1000;
    const DELAY_MAX_MS      = 3000;
    const INCLUDE_REACTION_EMOJI_IMAGES = false;
    const SINGLE_FILE_MAX_MESSAGES = 100_000;
    const SPLIT_PART_SIZE          = 50_000;
    const MAX_STALL_RETRIES = 3;
    const SAVE_INTERVAL     = 5000;
    const FORUM_STATE_KEY   = 'dex_forum_crawl';

    // ---------- State ----------
    const STATE = {
        running: false, stopped: false,
        forumCrawl: false,
        messages: [], capturedIds: new Set(),
        urlToFilename: new Map(), usedFilenames: new Set(),
        channelInfo: null, jsonFilename: '', mediaFolderName: '',
    };

    // ---------- SPA navigation detection ----------
    let __dexLastUrl = location.href;
    let __dexInitAttempts = 0;

    function __dexOnUrlChange() {
        if (location.href === __dexLastUrl) return;
        __dexLastUrl = location.href;
        console.log('[DEX] URL changed ->', location.href);

        const old = document.getElementById('dex-panel');
        if (old) old.remove();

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
        __dexInitAttempts = 0;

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

    // ---------- Storage Helpers ----------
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
            lastMessageId: STATE.messages[STATE.messages.length - 1]?.id || null
        };
        try { GM_setValue('dex_saved_state', JSON.stringify(stateToSave)); }
        catch (e) { console.error('[DEX] saveState failed', e); }
    }
    function clearStateFromStorage() { GM_deleteValue('dex_saved_state'); }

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
    async function abortableDelay(min, max) {
        return abortableSleep(min + Math.random() * (max - min));
    }
    const randomDelay = abortableDelay;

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
        // Current Discord (2024+) forum DOM
        if (document.querySelector('[data-grid-item-id^="forum-grid-view___card-"]')) return true;
        if (document.querySelector('[data-list-item-id="NO_LIST___forum-channel-header"]')) return true;
        // Legacy markers (kept as fallback)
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

    // Returns the <li> card elements for the current forum grid (new DOM),
    // or falls back to the legacy [data-list-id^="forum-channel-list-"] cards.
    function getForumCards() {
        const out = [];
        for (const el of document.querySelectorAll('[data-grid-item-id^="forum-grid-view___card-"]')) {
            const card = el.closest('li') || el.parentElement;
            if (card && !out.includes(card)) out.push(card);
        }
        return out;
    }

    function extractThreadIdFromCard(card) {
        // data-grid-item-id format: forum-grid-view___card-{section}-{threadId}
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

        // Build a uniform {card, postId} list from whichever DOM variant is present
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

            // Title — current DOM uses title_x1LvFB; legacy used postTitle
            const titleEl = card.querySelector('h3[class*="title_"]') ||
                            card.querySelector('h3[class*="postTitle"] span') ||
                            card.querySelector('h3[class*="postTitle"]');
            const title = titleEl ? titleEl.textContent.trim() : postId;

            // Author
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

            // Message count
            const countEl = card.querySelector('[class*="messageCountText_"]');
            const messageCount = countEl ? (parseInt(countEl.textContent.trim(), 10) || 0) : 0;

            // Last-activity text (relative; no exact timestamp is in the DOM)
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

            // Thumbnail — anchor carries the real source URL in data-safe-src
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
            // Dimensions: prefer naturalWidth/Height of the rendered image
            let thumbnailWidth = 0, thumbnailHeight = 0;
            const thumbImg = card.querySelector('[class*="imageWrapper"] img') ||
                             card.querySelector('img[class*="imageCover_"]');
            if (thumbImg && thumbImg.naturalWidth && thumbImg.naturalHeight) {
                thumbnailWidth = thumbImg.naturalWidth;
                thumbnailHeight = thumbImg.naturalHeight;
            }

            // Excerpt
            let excerpt = '';
            const excerptEl = card.querySelector('[id^="message-content-"]');
            if (excerptEl) excerpt = excerptEl.textContent.trim();

            // Reactions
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

    // ---------- Forum overview export ----------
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
            const entry = { fileName, sourceUrl };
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
                thumbnail,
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
                        value: valueEl ? valueEl.textContent.trim() : '',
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
            for (const a of item.querySelectorAll('a[class*="originalLink_"]')) {
                if (a.closest('[id^="message-reply-context-"]')) continue;
                if (a.closest('article[class*="embedFull_"]')) continue;
                const href = a.getAttribute('href');
                if (!href || !href.startsWith('http') || seen.has(href)) continue;
                seen.add(href);
                const fn = getLocalFilename(href);
                attachments.push({ id: '0', url: STATE.mediaFolderName + '\\' + fn, fileName: fn, fileSizeBytes: 0 });
            }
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
                id: messageId, type, timestamp,
                timestampEdited: null, callEndedTimestamp: null, isPinned: false, content,
                author: { id: authorName, name: authorName, discriminator: '0000', nickname: authorName,
                          color: null, isBot: false, roles: [],
                          avatarUrl: avatarUrl ? getLocalFilename(avatarUrl) : '' },
                attachments, embeds, stickers: [], reactions, mentions: [], inlineEmojis: [],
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

    // ---------- Capture loop ----------
    async function captureAll(isResuming = false) {
        STATE.running = true;
        STATE.stopped = false;

        if (!isResuming) {
            STATE.messages = []; STATE.capturedIds = new Set();
            STATE.urlToFilename = new Map(); STATE.usedFilenames = new Set();
        }

        try {
            const info = getChannelInfo();
            if (!info) { setStatus('Error: not in a channel'); return; }
            STATE.channelInfo = info;
            STATE.jsonFilename = buildJsonFilename(info);
            STATE.mediaFolderName = STATE.jsonFilename + '_Files';

            const cutoffInput = document.getElementById('dex-cutoff').value;
            const cutoffTime = cutoffInput ? new Date(cutoffInput + 'T23:59:59.999').getTime() : Infinity;

            const initialScroller = getScroller();
            if (!initialScroller) { setStatus('Error: scroller not found'); return; }
            const prevBehavior = initialScroller.style.scrollBehavior;
            initialScroller.style.scrollBehavior = 'auto';

            if (!(await abortableSleep(isResuming ? 3000 : 400))) return;

            setStatus('Capturing current view…');
            const initialAdded = captureCurrentDOM();

            if (isResuming && initialAdded === 0) {
                setStatus('Resume failed: no new messages at jump point.');
                if (!(await abortableSleep(3000))) return;
                const retryAdded = captureCurrentDOM();
                if (retryAdded === 0) {
                    setStatus('Resume failed. Scroll to last message and click Start.');
                    enableExport(true);
                    return;
                }
            }

            updateCount();

            let iter = 0;
            let staleCount = 0;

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

                const prevTop = scroller.scrollTop;
                scroller.scrollTop = Math.min(
                    scroller.scrollHeight,
                    prevTop + scroller.clientHeight * SCROLL_FRACTION
                );

                if (!(await abortableDelay(DELAY_MIN_MS, DELAY_MAX_MS))) break;

                const added = captureCurrentDOM();
                updateCount();

                const atBottom = scroller.scrollHeight > 0 &&
                                 (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 10);

                if (added === 0 && atBottom) {
                    setStatus('At bottom, waiting for Discord…');
                    if (!(await abortableSleep(2500))) break;
                    const addedMore = captureCurrentDOM();
                    updateCount();

                    if (addedMore === 0) {
                        staleCount++;
                        if (staleCount > MAX_STALL_RETRIES) {
                            if (STATE.forumCrawl) {
                                setStatus('Stalled — skipping to next thread.');
                                break;
                            }
                            setStatus('Stalled — saving progress and reloading…');
                            saveStateToStorage(cutoffInput);
                            if (!(await abortableSleep(1500))) break;
                            location.reload();
                            return;
                        }

                        setStatus(`Stalled. Wake-up retry (${staleCount}/${MAX_STALL_RETRIES})…`);
                        const upScroll = scroller.clientHeight * 1.5;
                        scroller.scrollTop = Math.max(0, scroller.scrollTop - upScroll);
                        scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -upScroll }));

                        if (!(await abortableSleep(1200))) break;

                        scroller.scrollTop = scroller.scrollHeight;
                        scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: upScroll }));

                        if (!(await abortableDelay(3000, 5000))) break;

                        const recovered = captureCurrentDOM();
                        updateCount();
                        if (recovered > 0) {
                            setStatus(`Recovered (${STATE.messages.length} captured)`);
                            staleCount = 0;
                        }
                    } else {
                        staleCount = 0;
                    }
                } else {
                    staleCount = 0;
                    setStatus(`Scrolling down… (${STATE.messages.length} captured)`);
                }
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
            setStatus(`Done: ${STATE.messages.length} messages captured` + (STATE.stopped ? ' (stopped)' : ''));
            enableExport(true);
        } catch (e) {
            console.error('[DEX]', e);
            setStatus('Error: ' + e.message);
        } finally {
            STATE.running = false;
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
    async function exportJsonStreamed() {
        if (!window.showSaveFilePicker) return false;
        let handle;
        try {
            handle = await window.showSaveFilePicker({
                suggestedName: STATE.jsonFilename,
                types: [{ description: 'JSON', accept: { 'application/json': ['.json'] } }],
            });
        } catch (e) { if (e.name === 'AbortError') return true; return false; }
        const w = await handle.createWritable();
        try {
            const header = buildHeaderJson();
            await w.write('{\n');
            for (const k of ['guild', 'channel', 'dateRange', 'exportedAt']) {
                const v = JSON.stringify(header[k], null, 2);
                await w.write(`  "${k}": ${indentLines(v, 2)},\n`);
            }
            await w.write('  "messages": [');
            const total = STATE.messages.length;
            let buf = '';
            for (let i = 0; i < total; i++) {
                const json = JSON.stringify(STATE.messages[i], null, 2);
                buf += (i === 0 ? '\n    ' : ',\n    ') + indentLines(json, 4);
                if (buf.length >= 1_000_000) {
                    await w.write(buf); buf = '';
                    if (i % 5000 === 0) setStatus(`Writing JSON… ${i.toLocaleString()}/${total.toLocaleString()}`);
                }
            }
            if (buf) await w.write(buf);
            await w.write('\n  ],\n');
            await w.write(`  "messageCount": ${total}\n`);
            await w.write('}\n');
        } finally { await w.close(); }
        return true;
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
        if (!STATE.channelInfo) return;
        if (STATE.messages.length === 0) { setStatus('Nothing to export'); return; }
        els.export.disabled = true;
        try {
            const canStream = !!window.showSaveFilePicker;
            const needsSplit = !canStream && STATE.messages.length > SINGLE_FILE_MAX_MESSAGES;
            if (canStream) {
                setStatus('Streaming JSON to disk…');
                const ok = await exportJsonStreamed();
                if (!ok) { setStatus('Preparing JSON…'); await exportJsonBlob(); }
            } else if (needsSplit) {
                await exportJsonSplit();
            } else {
                await exportJsonBlob();
            }
            await sleep(500);
            setStatus('Saving media list…');
            const mediaName = STATE.jsonFilename.replace(/\.json$/, '') + '_media.txt';
            download(mediaName, buildMediaList(), 'text/plain');
            setStatus(needsSplit
                ? `Done: ${Math.ceil(STATE.messages.length / SPLIT_PART_SIZE)} parts + media list.`
                : 'Done: JSON + media list saved');
        } catch (e) {
            console.error('[DEX] export error', e);
            setStatus('Export error: ' + e.message);
        } finally { els.export.disabled = false; }
    }

    // ---------- Forum capture (two-step) ----------
    async function startForumCapture() {
        const info = getForumInfo();
        if (!info) { setStatus('Error: not in a forum'); return; }

        let crawl = null;
        const existingStr = GM_getValue(FORUM_STATE_KEY, null);
        if (existingStr) {
            try {
                const parsed = JSON.parse(existingStr);
                if (parsed.forumId === info.forumId) crawl = parsed;
            } catch (e) {}
        }

        // Step 1: export the overview if we haven't yet
        if (!crawl || !crawl.overviewDone) {
            setStatus('Loading all threads…');
            await loadAllThreadsInOverview();
            if (STATE.stopped) { setStatus('Stopped during thread loading.'); return; }

            setStatus('Extracting thread list…');
            const threads = extractThreadsFromOverview();
            if (threads.length === 0) {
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
                threads,
                currentIndex: 0,
                cutoff: document.getElementById('dex-cutoff').value,
                overviewDone: true,
                startedAt: new Date().toISOString(),
            };
            GM_setValue(FORUM_STATE_KEY, JSON.stringify(crawl));
            GM_deleteValue('dex_saved_state');

            setStatus(`Overview saved (${threads.length} threads). Click again to capture each thread.`);
            return;
        }

        // Step 2: crawl
        if (crawl.currentIndex >= crawl.threads.length) {
            setStatus('All threads already captured.');
            GM_deleteValue(FORUM_STATE_KEY);
            return;
        }

        const next = crawl.threads[crawl.currentIndex];
        const threadName = next.name || next.title || next.id;
        setStatus(`Opening thread ${crawl.currentIndex + 1}/${crawl.threads.length}: ${threadName}`);
        await abortableSleep(1200);
        location.href = next.url;
    }

    async function continueForumCrawl(crawl) {
        STATE.forumCrawl = true;
        const thread = crawl.threads[crawl.currentIndex];
        const threadName = (thread && (thread.name || thread.title)) || 'thread';
        els.channel.textContent = `[Forum] ${crawl.forumName} – thread ${crawl.currentIndex + 1}/${crawl.threads.length}`;
        els.cutoff.value = crawl.cutoff || '';
        enableExport(false);
        els.start.disabled = true; els.clear.disabled = true; els.stop.disabled = false; els.cutoff.disabled = true;

        setStatus(`Capturing ${threadName}…`);
        if (!(await abortableSleep(1500))) return;

        await captureAll(false);

        if (STATE.stopped) {
            setStatus('Stopped. Click the button again to resume the forum crawl.');
            els.start.disabled = false; els.clear.disabled = false; els.stop.disabled = true; els.cutoff.disabled = false;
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
        GM_setValue(FORUM_STATE_KEY, JSON.stringify(crawl));

        await sleep(2500);
        if (STATE.stopped) {
            setStatus('Stopped. Click the button again to resume the forum crawl.');
            els.start.disabled = false; els.clear.disabled = false; els.stop.disabled = true; els.cutoff.disabled = false;
            return;
        }

        if (crawl.currentIndex < crawl.threads.length) {
            const next = crawl.threads[crawl.currentIndex];
            const nextName = next.name || next.title || 'thread';
            setStatus(`Next thread ${crawl.currentIndex + 1}/${crawl.threads.length}: ${nextName}`);
            await sleep(900);
            location.href = next.url;
        } else {
            setStatus(`Forum capture complete: ${crawl.threads.length} threads.`);
            GM_deleteValue(FORUM_STATE_KEY);
            els.start.disabled = false; els.clear.disabled = false; els.stop.disabled = true; els.cutoff.disabled = false;
        }
    }

    // ---------- UI ----------
    let els = {};
    function buildUI() {
        if (document.getElementById('dex-panel')) return;
        const panel = document.createElement('div');
        panel.id = 'dex-panel';
        panel.style.cssText = `position:fixed;bottom:20px;right:20px;z-index:999999;background:#2f3136;color:#dcddde;border-radius:8px;font-family:system-ui,-apple-system,sans-serif;font-size:13px;box-shadow:0 4px 24px rgba(0,0,0,.55);width:340px;`;
        panel.innerHTML = `
          <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 14px;border-bottom:1px solid #202225;background:#202225;border-radius:8px 8px 0 0;">
            <strong style="color:#fff;">Discord Export Tool</strong>
            <span id="dex-toggle" style="cursor:pointer;padding:2px 8px;color:#b9bbbe;user-select:none;">−</span>
          </div>
          <div id="dex-body" style="padding:12px 14px;">
            <div id="dex-channel" style="color:#b9bbbe;font-size:12px;margin-bottom:8px;"></div>
            <div id="dex-status" style="margin-bottom:8px;min-height:18px;color:#fff;">Ready</div>
            <div id="dex-count" style="margin-bottom:10px;color:#b9bbbe;">0 messages captured</div>

            <div style="margin-bottom:8px;">
              <label for="dex-cutoff" style="color:#b9bbbe;font-size:12px;display:block;margin-bottom:4px;">Stop after date (inclusive):</label>
              <input type="date" id="dex-cutoff" value="2077-07-09" style="width:100%; background:#202225; color:#fff; border:1px solid #4f545c; border-radius:4px; padding:6px; box-sizing:border-box;">
            </div>

            <div style="display:flex;gap:6px;margin-bottom:8px;">
              <button id="dex-start" style="flex:1;padding:8px;background:#5865f2;color:#fff;border:none;border-radius:4px;cursor:pointer;font-weight:600;">Start Capture</button>
              <button id="dex-stop" style="flex:1;padding:8px;background:#ed4245;color:#fff;border:none;border-radius:4px;cursor:pointer;font-weight:600;" disabled>Stop</button>
            </div>
            <div style="display:flex;gap:6px;">
              <button id="dex-clear" style="flex:1;padding:8px;background:#4f545c;color:#fff;border:none;border-radius:4px;cursor:pointer;font-weight:600;">Clear</button>
              <button id="dex-export" style="flex:2;padding:8px;background:#3ba55c;color:#fff;border:none;border-radius:4px;cursor:pointer;font-weight:600;" disabled>Export JSON + Media</button>
            </div>
            <div id="dex-hint" style="margin-top:8px;color:#888;font-size:11px;line-height:1.35;"></div>
          </div>`;
        document.body.appendChild(panel);

        els = {
            panel, toggle: document.getElementById('dex-toggle'), body: document.getElementById('dex-body'),
            channel: document.getElementById('dex-channel'), status: document.getElementById('dex-status'),
            count: document.getElementById('dex-count'), start: document.getElementById('dex-start'),
            stop: document.getElementById('dex-stop'), clear: document.getElementById('dex-clear'),
            export: document.getElementById('dex-export'), hint: document.getElementById('dex-hint'),
            cutoff: document.getElementById('dex-cutoff'),
        };

        els.hint.textContent = window.showSaveFilePicker
            ? 'Tip: scroll to the oldest message first. Streaming export available.'
            : `Tip: scroll to the oldest message first. Channels above ${SINGLE_FILE_MAX_MESSAGES.toLocaleString()} msgs will be split.`;

        els.toggle.onclick = () => {
            const hidden = els.body.style.display === 'none';
            els.body.style.display = hidden ? 'block' : 'none';
            els.toggle.textContent = hidden ? '−' : '+';
        };

        els.start.onclick = () => {
            enableExport(false);
            els.start.disabled = true; els.clear.disabled = true; els.stop.disabled = false; els.cutoff.disabled = true;
            const info = getChannelInfo();
            if (info) els.channel.textContent = (info.isDM ? '@ DM: ' : '# ') + (info.channelName || info.channelId);
            captureAll(false).then(() => {
                els.start.disabled = false; els.clear.disabled = false; els.stop.disabled = true; els.cutoff.disabled = false;
            });
        };

        els.stop.onclick = () => {
            STATE.stopped = true;
            setStatus('Stopping…');
        };

        els.clear.onclick = () => {
            if (STATE.running) return;
            STATE.messages = []; STATE.capturedIds = new Set();
            STATE.urlToFilename = new Map(); STATE.usedFilenames = new Set();
            STATE.channelInfo = null; STATE.jsonFilename = ''; STATE.mediaFolderName = '';
            updateCount(); setStatus('Cleared'); enableExport(false);
            clearStateFromStorage();
            GM_deleteValue(FORUM_STATE_KEY);
            const info = getChannelInfo();
            if (info) els.channel.textContent = (info.isDM ? '@ DM: ' : '# ') + (info.channelName || info.channelId);
        };

        els.export.onclick = () => { exportAll(); };
    }

    function setupForumMode() {
        const info = getForumInfo();
        if (info) els.channel.textContent = `[Forum] # ${info.forumName || info.forumId}`;

        let crawl = null;
        const existingStr = GM_getValue(FORUM_STATE_KEY, null);
        if (existingStr) {
            try {
                const parsed = JSON.parse(existingStr);
                if (parsed.forumId === info.forumId) crawl = parsed;
            } catch (e) {}
        }

        function refreshUI() {
            if (!crawl) {
                els.start.textContent = 'Export Forum Overview';
                els.hint.textContent =
                    'Click "Export Forum Overview" to save a JSON listing every thread with thumbnails, ' +
                    'plus a media link list. A second click then captures each thread sequentially.';
                return;
            }
            if (!crawl.overviewDone) {
                els.start.textContent = 'Export Forum Overview';
                els.hint.textContent = 'Overview export was interrupted. Click again to retry.';
                return;
            }
            const total = crawl.threads.length;
            const idx = crawl.currentIndex;
            if (idx < total) {
                els.start.textContent = `Capture Threads (${idx + 1}/${total})`;
                els.hint.textContent =
                    `Overview already exported (${total} threads). ` +
                    `Click to capture thread ${idx + 1} of ${total}: ${crawl.threads[idx].name || crawl.threads[idx].title || crawl.threads[idx].id}`;
            } else {
                els.start.textContent = 'Export Forum Overview';
                els.hint.textContent = `All ${total} threads captured. Click to start over.`;
                GM_deleteValue(FORUM_STATE_KEY);
                crawl = null;
            }
        }

        refreshUI();

        els.start.onclick = async () => {
            els.start.disabled = true; els.clear.disabled = true; els.stop.disabled = true; els.cutoff.disabled = true;
            try { await startForumCapture(); }
            catch (e) { setStatus('Error: ' + e.message); }
            if (document.getElementById('dex-panel')) {
                const nextStr = GM_getValue(FORUM_STATE_KEY, null);
                if (nextStr) {
                    try { crawl = JSON.parse(nextStr); } catch (e) { crawl = null; }
                } else {
                    crawl = null;
                }
                refreshUI();
                els.start.disabled = false; els.clear.disabled = false; els.stop.disabled = false; els.cutoff.disabled = false;
            }
        };

        els.stop.onclick = () => {
            STATE.stopped = true;
            setStatus('Stopped.');
            els.start.disabled = false; els.clear.disabled = false;
        };

        els.clear.onclick = () => {
            GM_deleteValue(FORUM_STATE_KEY);
            clearStateFromStorage();
            crawl = null;
            refreshUI();
            setStatus('Cleared forum crawl state');
        };
    }

    function setStatus(t) { if (els.status) els.status.textContent = t; }
    function updateCount() { if (els.count) els.count.textContent = STATE.messages.length + ' messages captured'; }
    function enableExport(on) { if (els.export) els.export.disabled = !on; }

    // ---------- Init ----------
    function init() {
        if (document.getElementById('dex-panel')) return;

        __dexInitAttempts++;

        if (isForumOverview()) {
            buildUI();
            setupForumMode();
            console.log('[DEX] Forum overview mode');
            return;
        }

        if (!document.querySelector('[data-list-id="chat-messages"]')) {
            if (isProbablyEmptyForum()) {
                console.log('[DEX] No forum list and no chat container after ' +
                    __dexInitAttempts + ' attempts — treating as empty forum');
                buildUI();
                setupForumMode();
                return;
            }
            setTimeout(init, 2000);
            return;
        }

        __dexInitAttempts = 0;
        buildUI();

        // 1) Pending forum crawl?
        const crawlStr = GM_getValue(FORUM_STATE_KEY, null);
        if (crawlStr) {
            try {
                const crawl = JSON.parse(crawlStr);
                const expected = crawl.threads[crawl.currentIndex];
                if (expected) {
                    const currentUrl = location.href.split('?')[0].split('#')[0];
                    const threadBase = expected.url.split('?')[0].split('#')[0];
                    if (currentUrl === threadBase || currentUrl.startsWith(threadBase + '/')) {
                        console.log('[DEX] Continuing forum crawl:', expected.name || expected.id);
                        continueForumCrawl(crawl);
                        return;
                    }
                }
            } catch (e) {
                console.error('[DEX] forum crawl state error', e);
                GM_deleteValue(FORUM_STATE_KEY);
            }
        }

        // 2) Standard resume
        const savedStr = GM_getValue('dex_saved_state', null);
        if (savedStr) {
            try {
                const saved = JSON.parse(savedStr);
                const currentUrl = location.href.split('?')[0].split('#')[0];
                if (saved.channelUrl && currentUrl !== saved.channelUrl) {
                    console.log('[DEX] Auto-resuming: navigating to', saved.channelUrl);
                    location.href = saved.channelUrl;
                    return;
                }
                console.log(`[DEX] Restoring ${saved.messages.length} captured messages…`);
                STATE.messages = saved.messages;
                STATE.capturedIds = new Set(saved.capturedIds);
                STATE.urlToFilename = new Map(saved.urlToFilename);
                STATE.usedFilenames = new Set(saved.usedFilenames);

                const info = getChannelInfo();
                STATE.channelInfo = info;
                STATE.jsonFilename = buildJsonFilename(info);
                STATE.mediaFolderName = STATE.jsonFilename + '_Files';

                if (saved.cutoff) document.getElementById('dex-cutoff').value = saved.cutoff;
                updateCount();

                setTimeout(async () => {
                    enableExport(false);
                    els.start.disabled = true; els.clear.disabled = true; els.stop.disabled = false; els.cutoff.disabled = true;

                    if (saved.lastMessageId) {
                        const el = document.getElementById(`message-content-${saved.lastMessageId}`)
                                || document.getElementById(`chat-messages-${saved.channelInfo?.channelId}-${saved.lastMessageId}`);
                        if (el) {
                            el.scrollIntoView({ behavior: 'instant', block: 'center' });
                            await abortableSleep(1500);
                        }
                    }

                    setStatus('Auto-resuming capture…');
                    await captureAll(true);
                    els.start.disabled = false; els.clear.disabled = false; els.stop.disabled = true; els.cutoff.disabled = false;
                }, 3000);
                return;
            } catch (e) {
                console.error('[DEX] Failed to parse saved state', e);
                clearStateFromStorage();
            }
        }

        console.log('[DEX] Discord Export Tool v2.3.0 ready');
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => setTimeout(init, 2000));
    } else { setTimeout(init, 2000); }
})();
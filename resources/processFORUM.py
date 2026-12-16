#!/usr/bin/env python3
"""
Unified Discord export processor.

Point it at a folder containing .json and .txt files produced by the
DCE TamperMonkey script. For every channel it finds, the script will:

  0. Rename the INPUT .json/.txt files: strip emojis, Unicode symbols
     and illegal chars. The [CHANNEL_ID] tag is preserved so grouping
     still works after renaming.

  1. Merge the channel's JSON parts (deduplicate by message ID).

  2. Download all media referenced by the matching .txt files into
     "_processed/<channel>.json_Files/".

  3. Patch the merged JSON:
       - strip Twitter resize suffixes (image.jpg_large -> image.jpg)
       - sanitize file names (no emoji/symbols/illegal chars)
       - rewrite every RELATIVE media reference to point at
         "<channel>.json_Files/<filename>" (external http(s) URLs
         are left alone aside from the Twitter-suffix fix).
     Rename already-downloaded media on disk to match.

  4. Sort messages chronologically (oldest -> newest).

Forum channels (channel.type == "GuildForum") are handled specially:
their overview JSON carries a `threads` array instead of messages. We
download the thread thumbnails / custom-emoji images, patch the
thumbnail + reaction refs, and rewrite each thread's `threadFileName`
to point at the sanitized name of the matching thread export in the
same _processed/ folder.

All channels are written FLAT into the same _processed/ folder:

  <input>/
    _processed/
      bug-hunter.json
      bug-hunter.json_Files/<media...>
      bug-hunter_failures.txt          (only if failures)
      give-away.json
      give-away.json_Files/<media...>
      バグ報告フォーム.json
      バグ報告フォーム.json_Files/<media...>
      フリュータイトル雑談.json               (forum overview)
      フリュータイトル雑談.json_Files/<thumbnails...>
      クライスタ- 関連.json                    (a thread of that forum)
      クライスタ- 関連.json_Files/<media...>
      ...

If two channels would produce the same name, the second gets
"<name>_<channel_id>" appended; references inside the JSON follow.

Grouping: same channel -> merged together; different channels
(even on the same server) -> separate JSON + media folder.

Usage:
  python process_discord_export.py
  python process_discord_export.py "C:/path/to/export"
"""
import json
import re
import sys
import time
import hashlib
import unicodedata
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path

# Windows consoles default to a legacy code page (e.g. cp1252) that cannot
# encode emojis in Discord export file names — force UTF-8 console output.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass

try:
    import requests
except ImportError:
    print('[ERROR] Missing dependency: pip install requests')
    sys.exit(1)


# --------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------
USER_AGENT = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
              'AppleWebKit/537.36 (KHTML, like Gecko) '
              'Chrome/120.0.0.0 Safari/537.36')
WORKERS = 4
TIMEOUT = 60
RETRY_NET_ERRORS = 2
IGNORE_SUFFIX = '_bigger.jpg'


# --------------------------------------------------------------------
# Sanitization
# --------------------------------------------------------------------
TWITTER_SUFFIX_RE = re.compile(
    r'\.(jpg|jpeg|png|webp|gif|mp4)_(large|orig|small|thumb)$',
    re.IGNORECASE,
)

# Windows-illegal + control chars + common slash-lookalikes.
_ILLEGAL_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f\uFF0F\uFF3C\u2044\u2215]')


def _strip_emoji_symbols(s):
    """Remove any Unicode char in Symbol (S*) or Other (C*) categories."""
    return ''.join(c for c in s if unicodedata.category(c)[0] not in 'SC')


def _sanitize_part(s, original):
    s = _strip_emoji_symbols(s)
    s = _ILLEGAL_RE.sub('_', s)
    s = re.sub(r'_+', '_', s)
    s = re.sub(r'\s+', ' ', s)
    s = s.rstrip(' ._').lstrip(' _')
    if not s:  # name was all emoji / symbols -> stable hash
        s = '_' + hashlib.md5(original.encode('utf-8')).hexdigest()[:8]
    return s


def sanitize_filename(fn):
    """Aggressively sanitize a filename for Windows and readability."""
    if not fn:
        return fn
    stem, dot, ext = fn.rpartition('.')
    if not dot:
        stem, ext = fn, ''
    new_stem = _sanitize_part(stem, stem)
    new_ext = _sanitize_part(ext, ext) if ext else ''
    return f'{new_stem}.{new_ext}' if new_ext else new_stem


def strip_twitter_suffix(s):
    if not s:
        return s
    return TWITTER_SUFFIX_RE.sub(r'.\1', s)


def patch_filename(s):
    """Display/file-name fields: Twitter suffix + full sanitization."""
    return sanitize_filename(strip_twitter_suffix(s))


def basename(path):
    if not path:
        return ''
    return path.replace('\\', '/').split('/')[-1]


def normalize_ref(name):
    """Same transformation for .txt entries AND JSON filename refs.

    Reduces to a bare filename first, so 'folder/foo.jpg' and
    'foo.jpg' normalize to the same key.
    """
    if not name:
        return ''
    b = basename(name)
    if not b:
        return ''
    return sanitize_filename(strip_twitter_suffix(b))


# --------------------------------------------------------------------
# Small helpers
# --------------------------------------------------------------------
def prompt(p):
    v = input(p).strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in ('"', "'"):
        v = v[1:-1]
    return v


def extract_prefix(stem):
    """Get a Discord ID from the filename: leading OR trailing [ID]."""
    m = re.search(r'\[([^\]]+)\](?:_[A-Za-z]+)?(?:\s*\(\d+\))?$', stem)
    if m:
        return m.group(1)
    m = re.match(r'^\[([^\]]+)\]', stem)
    return m.group(1) if m else None


def natural_key(p):
    """Sort by numeric ID so [id]2 < [id]10; handles _media and (N)."""
    m = re.search(
        r'\[(\d{15,})\](?:_[A-Za-z]+)?(?:\s*\((\d+)\))?\.(?:json|txt)$',
        p.name, re.IGNORECASE,
    )
    if m:
        num = int(m.group(2)) if m.group(2) else 0
        return (0, int(m.group(1)), num, p.name.lower())
    for pat in (r'\]\s*\(?(\d*)\)?\.json$', r'\]\s*\(?(\d*)\)?\.txt$'):
        m = re.search(pat, p.name, re.IGNORECASE)
        if m:
            num = m.group(1)
            return (0, int(num) if num else 0, 0, p.name.lower())
    return (1, 0, 0, p.name.lower())


def parse_ts(s):
    if not s:
        return datetime.min.replace(tzinfo=timezone.utc)
    if s.endswith('Z'):
        s = s[:-1] + '+00:00'
    try:
        return datetime.fromisoformat(s)
    except Exception:
        return datetime.min.replace(tzinfo=timezone.utc)


def msg_score(m):
    return (len(m.get('attachments') or []) * 1000
            + len(m.get('content') or '')
            + len(m.get('embeds') or []) * 100)


def is_bigger_ignored(*values):
    for v in values:
        if not v:
            continue
        s = v.split('?', 1)[0].split('#', 1)[0]
        if s.lower().endswith(IGNORE_SUFFIX):
            return True
    return False


# --------------------------------------------------------------------
# Phase 0: rename input .json / .txt files
# --------------------------------------------------------------------
def sanitize_input_files(folder):
    targets = [
        f for f in folder.iterdir()
        if f.is_file() and f.suffix.lower() in ('.json', '.txt')
    ]
    renames, skipped = [], []
    for f in targets:
        new_name = sanitize_filename(f.name)
        if new_name == f.name:
            continue
        target = folder / new_name
        if target.exists():
            skipped.append((f.name, new_name, 'target already exists'))
            continue
        try:
            f.rename(target)
            renames.append((f.name, new_name))
        except Exception as e:
            skipped.append((f.name, new_name, str(e)))
    return renames, skipped


# --------------------------------------------------------------------
# Parsing
# --------------------------------------------------------------------
def parse_txt(txt_path):
    entries = []
    with open(txt_path, 'r', encoding='utf-8') as f:
        for line in f:
            line = line.rstrip('\r\n')
            if not line or line.lstrip().startswith('#'):
                continue
            parts = line.split('\t', 1)
            if len(parts) != 2:
                continue
            fn, url = parts[0].strip(), parts[1].strip()
            if fn and url and not is_bigger_ignored(fn, url):
                entries.append((fn, url))
    return entries


def collect_json_refs(messages):
    refs = set()

    def add(p):
        b = basename(p)
        if b and not is_bigger_ignored(b):
            refs.add(normalize_ref(b))

    for m in messages:
        add((m.get('author') or {}).get('avatarUrl', ''))
        for att in m.get('attachments') or []:
            add(att.get('url', ''))
            add(att.get('fileName', ''))
        for emb in m.get('embeds') or []:
            add((emb.get('thumbnail') or {}).get('url', ''))
            for img in emb.get('images') or []:
                add(img.get('url', ''))
            add((emb.get('author') or {}).get('iconUrl', ''))
            add((emb.get('footer') or {}).get('iconUrl', ''))
            add((emb.get('video') or {}).get('url', ''))
        for st in m.get('stickers') or []:
            add(st.get('imageUrl', ''))
            add(st.get('url', ''))
        for r in m.get('reactions') or []:
            add((r.get('emoji') or {}).get('imageUrl', ''))
        for e in m.get('inlineEmojis') or []:
            add(e.get('imageUrl', ''))
    return refs


# --------------------------------------------------------------------
# Determine channel name + output naming (plan up-front, flat folder)
# --------------------------------------------------------------------
def determine_channel_name(group):
    """Sanitized channel name -> used for <name>.json and <name>.json_Files."""
    ch = (group['header'].get('channel') or {})
    name = ch.get('name')
    if name:
        clean = sanitize_filename(name)
        if clean:
            return clean
    # Fallback: original JSON stem, minus the trailing [ID] tag.
    for jf in group['json_files']:
        stem = re.sub(r'\s*\[[^\]]+\].*$', '', jf.stem)
        clean = sanitize_filename(stem)
        if clean:
            return clean
    return 'channel'


def plan_output_names(groups):
    """Assign unique flat output names to every channel group.

    Sets on each group:
      group['output_name']       e.g. 'bug-hunter'
      group['media_folder_name'] e.g. 'bug-hunter.json_Files'
    Collisions get '_<channel_id>' appended (falls back to a counter).
    """
    used = set()
    for key in sorted(groups):
        g = groups[key]
        base = determine_channel_name(g)

        # Prefer the channel ID for disambiguation; guild as fallback.
        disambig = None
        for gid, cid in sorted(g['channel_ids']):
            if cid and cid != '0':
                disambig = cid
                break
        if not disambig:
            for gid, cid in sorted(g['channel_ids']):
                if gid and gid != '0':
                    disambig = gid
                    break

        name = base
        if name.lower() in used:
            if disambig:
                name = f'{base}_{disambig}'
            i = 2
            while name.lower() in used:
                name = (f'{base}_{disambig}_{i}' if disambig
                        else f'{base}_{i}')
                i += 1
        used.add(name.lower())
        g['output_name'] = name
        g['media_folder_name'] = f'{name}.json_Files'


# --------------------------------------------------------------------
# JSON patching (URL refs + filename fields) — message channels
# --------------------------------------------------------------------
def patch_message(m, media_folder_name):
    """Rewrite the message:
        - url-ish fields -> <media_folder_name>/<sanitized basename>
          (external http(s) URLs only get the Twitter-suffix fix)
        - fileName fields -> sanitized basename only
    """
    changed = False

    def upd_url(obj, key):
        nonlocal changed
        if not isinstance(obj, dict) or key not in obj:
            return
        old = obj[key]
        if not isinstance(old, str) or not old:
            return
        if re.match(r'^https?://', old):
            new = strip_twitter_suffix(old)
        else:
            b = basename(strip_twitter_suffix(old))
            b = sanitize_filename(b) if b else ''
            new = f'{media_folder_name}/{b}' if b else old
        if new != old:
            obj[key] = new
            changed = True

    def upd_name(obj, key):
        nonlocal changed
        if not isinstance(obj, dict) or key not in obj:
            return
        old = obj[key]
        if not isinstance(old, str):
            return
        new = patch_filename(old)
        if new != old:
            obj[key] = new
            changed = True

    if 'author' in m:
        upd_url(m['author'], 'avatarUrl')
    for att in m.get('attachments') or []:
        upd_url(att, 'url')
        upd_name(att, 'fileName')
    for emb in m.get('embeds') or []:
        if emb.get('thumbnail'):
            upd_url(emb['thumbnail'], 'url')
        for img in emb.get('images') or []:
            upd_url(img, 'url')
        if emb.get('author'):
            upd_url(emb['author'], 'iconUrl')
        if emb.get('footer'):
            upd_url(emb['footer'], 'iconUrl')
        if emb.get('video'):
            upd_url(emb['video'], 'url')
    for st in m.get('stickers') or []:
        upd_url(st, 'imageUrl')
        upd_url(st, 'url')
    for r in m.get('reactions') or []:
        if r.get('emoji'):
            upd_url(r['emoji'], 'imageUrl')
    for e in m.get('inlineEmojis') or []:
        upd_url(e, 'imageUrl')
    return changed


# --------------------------------------------------------------------
# JSON patching — forum overview (threads)
# --------------------------------------------------------------------
def is_forum_overview(group):
    """True if this group's channel is a Discord forum (has threads, not messages)."""
    ch = group['header'].get('channel') or {}
    return str(ch.get('type', '')) == 'GuildForum'


def patch_forum_thread(thread, media_folder_name, thread_name_map):
    """Rewrite refs inside one thread entry of the overview JSON.

    The overview stores each thread's thumbnail and custom-emoji images as
    backslash-style paths into the overview's own _Files folder, plus a
    threadFileName pointing at the individual thread export (produced by
    the userscript as a separate JSON in this folder). After the post-
    processor renames both files to their sanitized forms, we update:
        - thumbnail.localUrl       -> <overview>_Files/<sanitized file>
        - thumbnail.fileName       -> sanitized raw filename
        - reactions[].emoji.imageUrl -> <overview>_Files/<sanitized file>
        - threadFileName           -> <thread's output_name>.json
    """
    changed = 0

    def rewrite_local(field_obj, key):
        nonlocal changed
        if not isinstance(field_obj, dict):
            return
        old = field_obj.get(key, '')
        if not old:
            return
        b = sanitize_filename(basename(old))
        new = f'{media_folder_name}/{b}' if b else old
        if new != old:
            field_obj[key] = new
            changed += 1

    def sanitize_name(field_obj, key):
        nonlocal changed
        if not isinstance(field_obj, dict):
            return
        old = field_obj.get(key, '')
        if not isinstance(old, str) or not old:
            return
        new = patch_filename(old)
        if new != old:
            field_obj[key] = new
            changed += 1

    th = thread.get('thumbnail')
    if isinstance(th, dict):
        rewrite_local(th, 'localUrl')
        sanitize_name(th, 'fileName')

    for r in thread.get('reactions') or []:
        em = r.get('emoji')
        if isinstance(em, dict):
            rewrite_local(em, 'imageUrl')

    old = thread.get('threadFileName', '')
    tid = str(thread.get('id', ''))
    if old and tid and tid in thread_name_map:
        new = f'{thread_name_map[tid]}.json'
        if new != old:
            thread['threadFileName'] = new
            changed += 1

    return changed


# --------------------------------------------------------------------
# Downloader
# --------------------------------------------------------------------
def build_candidates(url):
    candidates = [url]
    m = re.match(
        r'^https://images-ext-\d\.discordapp\.net/external/([^/]+)/(https?)/(.+)$',
        url,
    )
    if m:
        h, proto, rest = m.groups()
        candidates.append(f'https://cdn.discordapp.com/external/{h}/{proto}/{rest}')
        candidates.append(f'https://media.discordapp.net/external/{h}/{proto}/{rest}')
        other = 'images-ext-2' if 'images-ext-1' in url else 'images-ext-1'
        candidates.append(f'https://{other}.discordapp.net/external/{h}/{proto}/{rest}')
        candidates.append(f'{proto}://{rest}')
    return candidates


def download_one(url, target, session):
    if is_bigger_ignored(target.name, url):
        return ('skip', target.name, '')
    if target.exists() and target.stat().st_size > 0:
        return ('skip', target.name, '')
    if not url.startswith(('http://', 'https://')):
        return ('err', target.name, 'non-http URL')

    candidates = build_candidates(url)
    last_err = ''

    for cycle in range(1 + RETRY_NET_ERRORS):
        any_non_404 = False
        for cand in candidates:
            try:
                r = session.get(
                    cand, stream=True, timeout=TIMEOUT,
                    headers={'User-Agent': USER_AGENT,
                             'Referer': 'https://discord.com/'},
                )
            except Exception as e:
                last_err = str(e)[:120]
                any_non_404 = True
                continue

            if r.status_code == 404:
                last_err = '404'
                continue
            if r.status_code == 429:
                time.sleep(3)
                any_non_404 = True
                last_err = '429'
                continue
            if not r.ok:
                any_non_404 = True
                last_err = f'HTTP {r.status_code}'
                continue

            tmp = target.with_suffix(target.suffix + '.part')
            try:
                target.parent.mkdir(parents=True, exist_ok=True)
                with open(tmp, 'wb') as fh:
                    for chunk in r.iter_content(chunk_size=65536):
                        if chunk:
                            fh.write(chunk)
                tmp.replace(target)
                return ('ok', target.name, '')
            except Exception as e:
                last_err = f'write: {e}'
                any_non_404 = True
                try:
                    if tmp.exists():
                        tmp.unlink()
                except OSError:
                    pass

        if not any_non_404:
            return ('gone', target.name, '404')
        if cycle < RETRY_NET_ERRORS:
            time.sleep(2 * (cycle + 1))

    return ('err', target.name, last_err)


# --------------------------------------------------------------------
# Download-loop helper (used by both message channels and forum overviews)
# --------------------------------------------------------------------
def run_downloads(entries, media_dir, output_name, out_root):
    if not entries:
        return {'ok': 0, 'skip': 0, 'gone': 0, 'err': 0, 'failures': []}

    session = requests.Session()
    adapter = requests.adapters.HTTPAdapter(pool_maxsize=WORKERS + 2)
    session.mount('https://', adapter)
    session.mount('http://', adapter)

    ok = skip = gone = err = 0
    failures = []
    t0 = time.time()

    with ThreadPoolExecutor(max_workers=WORKERS) as ex:
        futures = {
            ex.submit(download_one, url, media_dir / fn, session): (fn, url)
            for fn, url in entries
        }
        for i, fut in enumerate(as_completed(futures), 1):
            status, fname, detail = fut.result()
            if status == 'ok':
                ok += 1
            elif status == 'skip':
                skip += 1
            elif status == 'gone':
                gone += 1
                failures.append(('GONE', fname, futures[fut][1], detail))
            else:
                err += 1
                failures.append(('ERR', fname, futures[fut][1], detail))
            if status in ('ok', 'gone', 'err'):
                print(f'    [{i:>5}/{len(entries)}] '
                      f'{status.upper():5} {fname}')

    print(f'  Download finished in {time.time() - t0:.1f}s: '
          f'{ok} ok, {skip} skipped, {gone} gone, {err} errors')

    if failures:
        fail_path = out_root / f'{output_name}_failures.txt'
        with open(fail_path, 'w', encoding='utf-8') as fh:
            fh.write(f'# Generated: {time.strftime("%Y-%m-%d %H:%M:%S")}\n')
            for status, fname, url, det in sorted(failures):
                fh.write(f'{status}\t{fname}\t{url}\t{det}\n')
        print(f'  Failure log: {fail_path.name}')

    return {'ok': ok, 'skip': skip, 'gone': gone, 'err': err,
            'failures': failures}


# --------------------------------------------------------------------
# Channel grouping
# --------------------------------------------------------------------
def derive_channel_key(data, json_path):
    cid = (data.get('channel') or {}).get('id')
    gid = (data.get('guild') or {}).get('id')
    if cid and cid != '0':
        return f'channel_{cid}'
    if gid and gid != '0':
        return f'guild_{gid}'
    prefix = extract_prefix(json_path.stem)
    if prefix:
        return f'prefix_{prefix}'
    return 'default'


def load_json_groups(folder):
    groups = {}
    for jf in sorted(folder.glob('*.json'), key=natural_key):
        try:
            with open(jf, 'r', encoding='utf-8') as f:
                data = json.load(f)
        except Exception as e:
            print(f'  [WARN] Skipping {jf.name}: {e}')
            continue

        key = derive_channel_key(data, jf)
        if key not in groups:
            groups[key] = {
                'header': {
                    'guild': data.get('guild', {'id': '0', 'name': '', 'iconUrl': ''}),
                    'channel': data.get('channel', {
                        'id': '0', 'type': 'GuildTextChat',
                        'categoryId': None, 'category': None,
                        'name': '', 'topic': None,
                    }),
                    'dateRange': data.get('dateRange', {'after': None, 'before': None}),
                },
                'messages_by_id': {},
                'json_files': [],
                'channel_ids': set(),
                'txt_files': [],
            }

        g = groups[key]
        g['json_files'].append(jf)
        gid = (data.get('guild') or {}).get('id', '0')
        cid = (data.get('channel') or {}).get('id', '0')
        g['channel_ids'].add((gid, cid))

        for m in data.get('messages', []):
            mid = m.get('id')
            if not mid:
                continue
            cur = g['messages_by_id'].get(mid)
            if cur is None or msg_score(m) > msg_score(cur):
                g['messages_by_id'][mid] = m
    return groups


def assign_txt_files(groups, folder):
    txt_files = sorted(folder.glob('*.txt'), key=natural_key)
    if not txt_files:
        return

    unmatched = []
    for tf in txt_files:
        prefix = extract_prefix(tf.stem)
        matched = False
        if prefix:
            for key, g in groups.items():
                if key in (f'channel_{prefix}', f'guild_{prefix}', f'prefix_{prefix}'):
                    g['txt_files'].append(tf)
                    matched = True
                    break
                for gid, cid in g['channel_ids']:
                    if prefix in (cid, gid):
                        g['txt_files'].append(tf)
                        matched = True
                        break
                if matched:
                    break
        if not matched:
            unmatched.append(tf)

    for tf in unmatched:
        try:
            entries = parse_txt(tf)
        except Exception:
            entries = []
        if not entries:
            continue

        txt_fns = {normalize_ref(fn) for fn, _ in entries}
        best_key, best_overlap = None, 0
        for key, g in groups.items():
            refs = collect_json_refs(g['messages_by_id'].values())
            overlap = len(txt_fns & refs)
            if overlap > best_overlap:
                best_overlap = overlap
                best_key = key

        if best_key and best_overlap > 0:
            groups[best_key]['txt_files'].append(tf)
        elif len(groups) == 1:
            list(groups.values())[0]['txt_files'].append(tf)
        else:
            print(f'  [WARN] Could not attribute {tf.name} to a channel; '
                  f'attaching to all {len(groups)}.')
            for g in groups.values():
                g['txt_files'].append(tf)


# --------------------------------------------------------------------
# Per-channel pipeline — normal message channels (text, DM, threads)
# --------------------------------------------------------------------
def process_channel(key, group, out_root):
    print(f'\n{"=" * 70}')
    print(f'Channel group: {key}')
    print(f'  {len(group["json_files"])} JSON part(s), '
          f'{len(group["txt_files"])} TXT file(s), '
          f'{len(group["messages_by_id"]):,} unique message(s)')
    print('=' * 70)

    messages = sorted(group['messages_by_id'].values(),
                      key=lambda m: parse_ts(m.get('timestamp', '')))
    if not messages:
        print('  No messages, skipping.')
        return

    if len(group['channel_ids']) > 1:
        print(f'  [WARN] Files reference {len(group["channel_ids"])} '
              f'distinct channel IDs:')
        for gid, cid in sorted(group['channel_ids']):
            print(f'    guild={gid} channel={cid}')

    output_name = group['output_name']
    media_folder_name = group['media_folder_name']
    output_json_name = f'{output_name}.json'

    # FLAT layout: everything goes straight into out_root.
    media_dir = out_root / media_folder_name
    media_dir.mkdir(parents=True, exist_ok=True)

    print(f'  Output JSON : {output_json_name}')
    print(f'  Media folder: {media_folder_name}')

    # --- Build entries from .txt files ---
    entries = {}
    for tf in group['txt_files']:
        try:
            for fn, url in parse_txt(tf):
                entries[normalize_ref(fn)] = url
        except Exception as e:
            print(f'  [WARN] {tf.name}: {e}')

    # --- Download ---
    if entries:
        refs = collect_json_refs(messages)
        to_download = [
            (fn, url) for fn, url in entries.items()
            if fn in refs and not is_bigger_ignored(fn, url)
        ]
        missing = refs - set(entries)
        orphans = set(entries) - refs

        print(f'  TXT entries: {len(entries):,} | '
              f'JSON refs: {len(refs):,} | '
              f'To download: {len(to_download):,}')
        if orphans:
            print(f'  [INFO] {len(orphans)} txt entr(ies) not referenced by JSON')
        if missing:
            print(f'  [WARN] {len(missing)} JSON ref(s) missing from txt')

        run_downloads(to_download, media_dir, output_name, out_root)
    else:
        print('  No .txt entries - skipping download.')

    # --- Patch JSON (filenames + rewrite refs to <folder>/<file>) ---
    patched = 0
    for m in messages:
        if patch_message(m, media_folder_name):
            patched += 1
    if patched:
        print(f'  Patched {patched:,} message(s) in JSON')

    # --- Rename pre-existing media files that aren't sanitized yet ---
    if media_dir.exists():
        renamed = 0
        for f in media_dir.iterdir():
            if not f.is_file():
                continue
            new_name = normalize_ref(f.name)
            if new_name == f.name:
                continue
            target = media_dir / new_name
            if target.exists():
                print(f'    [SKIP] {new_name} exists; not renaming {f.name}')
                continue
            try:
                f.rename(target)
                renamed += 1
                print(f'    [RENAMED] {f.name} -> {new_name}')
            except Exception as e:
                print(f'    [ERR] Could not rename {f.name}: {e}')
        if renamed:
            print(f'  Renamed {renamed} media file(s) on disk')

    # --- Write final merged JSON ---
    merged = {
        'guild': group['header']['guild'],
        'channel': group['header']['channel'],
        'dateRange': group['header']['dateRange'],
        'exportedAt': datetime.now().astimezone().isoformat(),
        'messages': messages,
        'messageCount': len(messages),
    }
    merged_path = out_root / output_json_name
    with open(merged_path, 'w', encoding='utf-8') as f:
        json.dump(merged, f, indent=2, ensure_ascii=False)

    print(f'  Wrote : {merged_path.name}')
    print(f'  Sorted: {len(messages):,} messages')
    print(f'    First: {messages[0].get("timestamp", "?")}')
    print(f'    Last : {messages[-1].get("timestamp", "?")}')


# --------------------------------------------------------------------
# Per-channel pipeline — forum overview
# --------------------------------------------------------------------
def process_forum_overview(key, group, out_root, thread_name_map):
    print(f'\n{"=" * 70}')
    print(f'Forum overview: {key}')
    print('=' * 70)

    if len(group['json_files']) != 1:
        print(f'  [WARN] Expected 1 overview JSON, got '
              f'{len(group["json_files"])} — using the first.')
    jf = group['json_files'][0]
    try:
        with open(jf, 'r', encoding='utf-8') as f:
            data = json.load(f)
    except Exception as e:
        print(f'  [ERROR] Could not read {jf.name}: {e}')
        return

    threads = data.get('threads') or []
    if not threads:
        print('  No threads in overview, skipping.')
        return

    output_name = group['output_name']
    media_folder_name = group['media_folder_name']
    output_json_name = f'{output_name}.json'
    media_dir = out_root / media_folder_name
    media_dir.mkdir(parents=True, exist_ok=True)

    print(f'  Output JSON : {output_json_name}')
    print(f'  Media folder: {media_folder_name}')
    print(f'  Threads     : {len(threads)}')

    # --- Build entries from the overview's _media.txt ---
    entries = {}
    for tf in group['txt_files']:
        try:
            for fn, url in parse_txt(tf):
                entries[normalize_ref(fn)] = url
        except Exception as e:
            print(f'  [WARN] {tf.name}: {e}')

    if entries:
        print(f'  TXT entries: {len(entries):,}')
        run_downloads(list(entries.items()), media_dir, output_name, out_root)
    else:
        print('  No .txt entries - skipping download.')

    # --- Rename pre-existing media files that aren't sanitized yet ---
    if media_dir.exists():
        renamed = 0
        for f in media_dir.iterdir():
            if not f.is_file():
                continue
            new_name = normalize_ref(f.name)
            if new_name == f.name:
                continue
            target = media_dir / new_name
            if target.exists():
                continue
            try:
                f.rename(target)
                renamed += 1
            except Exception as e:
                print(f'    [ERR] Could not rename {f.name}: {e}')
        if renamed:
            print(f'  Renamed {renamed} media file(s) on disk')

    # --- Patch thread refs and write the overview ---
    patched = sum(patch_forum_thread(t, media_folder_name, thread_name_map)
                  for t in threads)
    if patched:
        print(f'  Patched {patched:,} reference(s) in the overview JSON')

    matched_threads = sum(1 for t in threads
                          if str(t.get('id', '')) in thread_name_map)
    print(f'  {matched_threads}/{len(threads)} thread refs '
          f'resolved to a sanitized filename')
    unresolved = [t.get('name', t.get('id', '?')) for t in threads
                  if str(t.get('id', '')) not in thread_name_map]
    if unresolved:
        print(f'  [WARN] {len(unresolved)} thread(s) have no matching JSON '
              f'in this folder:')
        for n in unresolved[:10]:
            print(f'    {n}')
        if len(unresolved) > 10:
            print(f'    … and {len(unresolved) - 10} more')

    data['exportedAt'] = datetime.now().astimezone().isoformat()
    data['threadCount'] = len(threads)
    merged_path = out_root / output_json_name
    with open(merged_path, 'w', encoding='utf-8') as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
    print(f'  Wrote : {merged_path.name}')


# --------------------------------------------------------------------
# Main
# --------------------------------------------------------------------
def main():
    print('=== Unified Discord Export Processor ===\n')

    if len(sys.argv) > 1:
        folder = Path(sys.argv[1])
    else:
        folder = Path(prompt('Folder containing .json and .txt files: '))

    if not folder.is_dir():
        print(f'[ERROR] Not a folder: {folder}')
        sys.exit(1)

    # --- Phase 0: sanitize input file names ---
    print(f'\nSanitizing input .json/.txt file names in {folder}...')
    renames, skipped = sanitize_input_files(folder)
    if renames:
        print(f'  Renamed {len(renames)} file(s):')
        for old, new in renames:
            print(f'    {old}')
            print(f'    -> {new}')
    else:
        print('  All names already clean.')
    if skipped:
        print(f'  [WARN] {len(skipped)} file(s) could not be renamed:')
        for old, new, reason in skipped:
            print(f'    {old} -> {new}: {reason}')

    # --- Phase 1: scan + group ---
    print(f'\nScanning {folder}...')
    groups = load_json_groups(folder)
    if not groups:
        print('[ERROR] No .json files found (or all unreadable).')
        sys.exit(1)

    # Plan flat output names (deduplicates collisions across channels).
    plan_output_names(groups)

    # Build thread_id -> output_name map so the forum overview can rewrite
    # each thread entry's threadFileName. Only non-forum channels participate;
    # forums are excluded (their id is a forum, not a thread).
    thread_name_map = {}
    for g in groups.values():
        ch = g['header'].get('channel') or {}
        cid = str(ch.get('id', '0'))
        if not cid or cid == '0':
            continue
        if str(ch.get('type', '')) == 'GuildForum':
            continue
        thread_name_map[cid] = g['output_name']

    print(f'\nFound {len(groups)} channel group(s):')
    for key, g in groups.items():
        ch = (g['header'].get('channel') or {}).get('name') or '?'
        ch_type = (g['header'].get('channel') or {}).get('type', '?')
        kind = ' [forum]' if is_forum_overview(g) else ''
        print(f'  {key}  ({ch}, {ch_type}){kind} -> '
              f'{g["output_name"]}.json  '
              f'[{len(g["json_files"])} json, '
              f'{len(g["messages_by_id"]):,} unique msgs]')

    assign_txt_files(groups, folder)

    out_root = folder / '_processed'
    out_root.mkdir(exist_ok=True)

    for key, g in groups.items():
        try:
            if is_forum_overview(g):
                process_forum_overview(key, g, out_root, thread_name_map)
            else:
                process_channel(key, g, out_root)
        except Exception as e:
            print(f'[ERROR] Failed to process {key}: {e}')
            import traceback
            traceback.print_exc()

    print(f'\n=== All done. Output: {out_root} ===')


if __name__ == '__main__':
    main()
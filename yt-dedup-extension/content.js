/**
 * YT Playlist Deduplicator — Content Script v3
 *
 * Two removal strategies, in order of preference:
 *  1. API path: call YouTube's internal `youtubei/v1/playlist/edit` endpoint with
 *     each entry's `setVideoId` (the unique handle for a specific playlist entry).
 *  2. DOM path: open each entry's "…" menu and click the localized
 *     "Remove from <playlist>" item. The list is re-scanned after every removal
 *     because YouTube re-renders the DOM, so stale indices are never reused.
 */

if (!window.__ytDedup_v3) {
  window.__ytDedup_v3 = true;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function sendProgress(pct, label, detail) {
  try { chrome.runtime.sendMessage({ type: 'SCAN_PROGRESS', pct, label, detail }); } catch (e) {}
}

// ─── YouTube internal config + auth ──────────────────────────────────────────

function getYtConfig() {
  const cfg = (window.ytcfg && window.ytcfg.data_) ? window.ytcfg.data_ : {};
  return {
    apiKey:        cfg.INNERTUBE_API_KEY || '',
    clientName:    cfg.INNERTUBE_CLIENT_NAME || 'WEB',
    clientVersion: cfg.INNERTUBE_CLIENT_VERSION || '2.20240101.00.00',
    visitorData:   cfg.VISITOR_DATA || '',
  };
}

function getSapisid() {
  const cookies = document.cookie.split('; ');
  const read = name => {
    const c = cookies.find(x => x.startsWith(name + '='));
    return c ? c.slice(name.length + 1) : '';
  };
  return read('SAPISID') || read('__Secure-3PAPISID') || read('__Secure-1PAPISID') || '';
}

async function buildSapisidHash() {
  const sapisid = getSapisid();
  if (!sapisid) return '';
  const now = Math.floor(Date.now() / 1000);
  const msg = `${now} ${sapisid} ${location.origin}`;
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(msg));
  const hash = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  return `SAPISIDHASH ${now}_${hash}`;
}

// ─── Scroll to load every playlist item ──────────────────────────────────────

async function loadAllItems() {
  sendProgress(10, 'Loading all videos…', 'Scrolling to reveal all items…');

  let lastCount = 0;
  let stableRounds = 0;

  while (stableRounds < 4) {
    window.scrollTo(0, document.documentElement.scrollHeight);
    await sleep(900);
    const count = document.querySelectorAll('ytd-playlist-video-renderer').length;
    if (count === lastCount) { stableRounds++; } else { stableRounds = 0; lastCount = count; }
    sendProgress(
      Math.min(10 + Math.floor((stableRounds / 4) * 35), 45),
      'Loading all videos…',
      `Found ${count} items so far…`
    );
  }

  window.scrollTo(0, 0);
  return document.querySelectorAll('ytd-playlist-video-renderer');
}

// ─── Read the Polymer data backing a renderer element ────────────────────────

function getRendererData(el) {
  // YouTube's custom elements expose their data model in a few ways depending
  // on the Polymer/Lit version. Try them all and return the first that looks right.
  const candidates = [
    el.polymerController && el.polymerController.data,
    el.inst && el.inst.data,
    el.__data && el.__data.data,
    el.data,
    el.__data,
  ];
  for (const c of candidates) {
    if (c && (c.setVideoId || c.videoId || c.menu)) return c;
  }
  return null;
}

// Dig a setVideoId out of the menu's removal endpoint, whatever shape it takes.
function setVideoIdFromMenu(data) {
  try {
    const items = data?.menu?.menuRenderer?.items || [];
    for (const item of items) {
      const ep = item?.menuServiceItemRenderer?.serviceEndpoint
              || item?.menuNavigationItemRenderer?.navigationEndpoint;
      const actions = ep?.playlistEditEndpoint?.actions;
      if (Array.isArray(actions)) {
        const act = actions.find(a => a.setVideoId);
        if (act) return act.setVideoId;
      }
    }
  } catch (e) {}
  return null;
}

// ─── Extract video info (videoId + setVideoId + title) ───────────────────────

function extractVideoInfo(el, index) {
  const link = el.querySelector('a#video-title, a[href*="/watch"]');
  if (!link) return null;
  const href = link.getAttribute('href') || '';
  const m = href.match(/[?&]v=([a-zA-Z0-9_-]{11})/);
  if (!m) return null;
  const videoId = m[1];

  let setVideoId = null;
  const data = getRendererData(el);
  if (data) {
    setVideoId = data.setVideoId || setVideoIdFromMenu(data) || null;
  }

  const title = (link.textContent || '').trim() || link.getAttribute('title') || 'Unknown';
  return { videoId, setVideoId, title, index };
}

// ─── Scan for duplicates ─────────────────────────────────────────────────────

async function scanForDuplicates() {
  const allItems = await loadAllItems();
  sendProgress(50, 'Analyzing videos…', `Processing ${allItems.length} items…`);

  const seen = new Map();
  const duplicateMap = new Map();

  allItems.forEach((el, index) => {
    const info = extractVideoInfo(el, index);
    if (!info) return;

    if (seen.has(info.videoId)) {
      if (!duplicateMap.has(info.videoId)) {
        duplicateMap.set(info.videoId, {
          videoId: info.videoId,
          title: info.title,
          count: 2,
          entries: [seen.get(info.videoId), info],
        });
      } else {
        const entry = duplicateMap.get(info.videoId);
        entry.count++;
        entry.entries.push(info);
      }
    } else {
      seen.set(info.videoId, info);
    }
  });

  sendProgress(80, 'Building removal list…', `${duplicateMap.size} duplicated video(s) found`);

  // Remove every occurrence except the first.
  const toRemove = [];
  duplicateMap.forEach(({ entries }) => {
    entries.slice(1).forEach(e => toRemove.push(e));
  });
  toRemove.sort((a, b) => b.index - a.index); // bottom-up for the DOM fallback

  const hasSetVideoIds = toRemove.length > 0 && toRemove.every(e => e.setVideoId);

  sendProgress(95, 'Scan complete!', '');

  return {
    total: allItems.length,
    duplicates: Array.from(duplicateMap.values()).map(d => ({
      videoId: d.videoId, title: d.title, count: d.count,
    })),
    toRemove,                                   // full objects incl. setVideoId + videoId
    removeVideoIds: toRemove.map(e => e.videoId), // for the DOM fallback
    hasSetVideoIds,
  };
}

// ─── Remove via YouTube's internal playlist/edit API ─────────────────────────

async function removeViaApi(entries, playlistId) {
  const cfg = getYtConfig();
  const authHeader = await buildSapisidHash();
  if (!cfg.apiKey) return { removed: 0, attempted: entries.length, reason: 'no-api-key' };

  const headers = {
    'Content-Type': 'application/json',
    'X-YouTube-Client-Name': '1',
    'X-YouTube-Client-Version': cfg.clientVersion,
  };
  if (authHeader) {
    headers['Authorization'] = authHeader;
    headers['X-Origin'] = location.origin;
  }
  if (cfg.visitorData) headers['X-Goog-Visitor-Id'] = cfg.visitorData;

  const url = `https://www.youtube.com/youtubei/v1/playlist/edit?key=${cfg.apiKey}&prettyPrint=false`;
  const BATCH = 50;
  let removed = 0;

  for (let i = 0; i < entries.length; i += BATCH) {
    const batch = entries.slice(i, i + BATCH);
    const body = {
      playlistId,
      actions: batch.map(e => ({
        action: 'ACTION_REMOVE_VIDEO',
        setVideoId: e.setVideoId,
        removedVideoId: e.videoId,
      })),
      context: {
        client: {
          clientName: cfg.clientName,
          clientVersion: cfg.clientVersion,
          hl: 'en',
          gl: 'US',
        },
      },
    };

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        credentials: 'include',
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.status === 'STATUS_SUCCEEDED') {
        removed += batch.length;
      } else {
        console.warn('[YTDedup] API batch failed:', res.status, json);
        // Bail to let the caller fall back to the DOM path.
        return { removed, attempted: entries.length, reason: 'api-rejected' };
      }
    } catch (e) {
      console.error('[YTDedup] API call error:', e);
      return { removed, attempted: entries.length, reason: 'api-error' };
    }
    await sleep(300);

    sendProgress(
      Math.min(50 + Math.floor((removed / entries.length) * 45), 95),
      'Removing duplicates…',
      `Removed ${removed}/${entries.length}…`
    );
  }

  return { removed, attempted: entries.length, reason: 'ok' };
}

// ─── Fallback: remove via the "…" menu, re-scanning each pass ─────────────────

// The remove item is localized (e.g. Arabic "إزالة من …"). Match it structurally:
// it is the menu item whose endpoint carries a playlistEditEndpoint, and as a
// text fallback we match common "remove" verbs across languages.
const REMOVE_TEXT_HINTS = ['remove from', 'إزالة', 'quitar de', 'supprimer', 'entfernen', 'удалить', 'から削除', '에서 삭제', '移除', '删除'];

function findRendererByVideoId(videoId) {
  const items = document.querySelectorAll('ytd-playlist-video-renderer');
  for (const el of items) {
    const link = el.querySelector('a#video-title, a[href*="/watch"]');
    const href = link ? (link.getAttribute('href') || '') : '';
    if (href.includes(`v=${videoId}`)) return el;
  }
  return null;
}

async function clickRemoveInOpenMenu() {
  // Prefer the menu item that actually edits the playlist (language-agnostic).
  const serviceItems = document.querySelectorAll('ytd-menu-service-item-renderer, tp-yt-paper-item');
  for (const el of serviceItems) {
    const text = (el.textContent || '').trim().toLowerCase();
    if (REMOVE_TEXT_HINTS.some(h => text.includes(h))) {
      el.click();
      return true;
    }
  }
  return false;
}

async function removeViaDom(videoIds) {
  let removed = 0;

  for (let i = 0; i < videoIds.length; i++) {
    const videoId = videoIds[i];
    try {
      const el = findRendererByVideoId(videoId);
      if (!el) { console.warn('[YTDedup] entry not found (already gone?):', videoId); continue; }

      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      await sleep(250);

      const menuBtn = el.querySelector('ytd-menu-renderer yt-icon-button button')
                   || el.querySelector('ytd-menu-renderer button')
                   || el.querySelector('button[aria-label]');
      if (!menuBtn) { console.warn('[YTDedup] no menu button for', videoId); continue; }

      menuBtn.click();
      await sleep(600);

      const clicked = await clickRemoveInOpenMenu();
      if (clicked) {
        removed++;
      } else {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        console.warn('[YTDedup] remove option not found for', videoId);
      }
      await sleep(600);

      sendProgress(
        Math.min(50 + Math.floor(((i + 1) / videoIds.length) * 45), 95),
        'Removing duplicates…',
        `Removed ${removed}/${videoIds.length}…`
      );
    } catch (e) {
      console.error('[YTDedup] DOM removal error for', videoId, e);
    }
  }
  return { removed, attempted: videoIds.length, reason: 'ok' };
}

// ─── Playlist ID ─────────────────────────────────────────────────────────────

function getPlaylistId() {
  const match = location.href.match(/[?&]list=([^&]+)/);
  return match ? match[1] : null;
}

// ─── Message handler ─────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'SCAN') {
    scanForDuplicates()
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ error: err.message }));
    return true;
  }

  if (msg.type === 'REMOVE') {
    const { toRemove, removeVideoIds } = msg;
    const playlistId = getPlaylistId();

    (async () => {
      const total = (removeVideoIds && removeVideoIds.length) || (toRemove && toRemove.length) || 0;
      if (total === 0) {
        sendResponse({ success: false, removed: 0, attempted: 0, error: 'Nothing to remove.' });
        return;
      }

      const canUseApi = playlistId && toRemove && toRemove.length > 0 && toRemove.every(e => e.setVideoId);
      let result = { removed: 0, attempted: total, reason: 'none' };
      let method = 'dom';

      if (canUseApi) {
        method = 'api';
        result = await removeViaApi(toRemove, playlistId);
        // If the API removed nothing (auth/param rejection), fall back to the DOM.
        if (result.removed === 0) {
          method = 'dom';
          result = await removeViaDom(removeVideoIds);
        }
      } else {
        result = await removeViaDom(removeVideoIds);
      }

      sendResponse({
        success: result.removed > 0,
        removed: result.removed,
        attempted: result.attempted,
        method,
        error: result.removed === 0 ? 'No entries could be removed. Make sure you own this playlist.' : undefined,
      });
    })().catch(err => sendResponse({ success: false, removed: 0, error: err.message }));

    return true;
  }
});

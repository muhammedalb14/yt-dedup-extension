// State management
const states = ['not-playlist', 'ready', 'scanning', 'results', 'clean', 'done'];

function showState(name) {
  states.forEach(s => {
    const el = document.getElementById(`state-${s}`);
    if (el) el.style.display = 'none';
  });
  const target = document.getElementById(`state-${name}`);
  if (target) target.style.display = 'block';
  const resetBtn = document.getElementById('btn-reset');
  if (resetBtn) {
    resetBtn.style.display = ['results', 'clean', 'done'].includes(name) ? 'inline' : 'none';
  }
}

function updateProgress(pct, label, detail) {
  const fill = document.getElementById('progress-fill');
  const pctEl = document.getElementById('scan-pct');
  const labelEl = document.getElementById('scan-label');
  const detailEl = document.getElementById('scan-detail');
  if (fill) fill.style.width = pct + '%';
  if (pctEl) pctEl.textContent = pct + '%';
  if (label && labelEl) labelEl.textContent = label;
  if (detail && detailEl) detailEl.textContent = detail;
}

// Check if we're on a playlist page
async function checkCurrentTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0];
    if (!tab) return false;
    // tab.url may be undefined if we don't have tabs permission — use tab.pendingUrl as fallback
    const url = tab.url || tab.pendingUrl || '';
    return url.includes('youtube.com/playlist') || url.includes('youtube.com/watch') && url.includes('list=');
  } catch (e) {
    console.error('Tab check error:', e);
    return false;
  }
}

// Inject and run the scanner in the page
async function scanPlaylist() {
  showState('scanning');
  updateProgress(5, 'Injecting scanner…', 'Preparing…');

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (!tab) {
    showState('ready');
    alert('Could not find active tab.');
    return;
  }

  // Listen for progress messages from content script
  const progressListener = (msg) => {
    if (msg.type === 'SCAN_PROGRESS') {
      updateProgress(msg.pct, msg.label, msg.detail);
    }
  };
  chrome.runtime.onMessage.addListener(progressListener);

  let result;
  try {
    // Always inject fresh to be safe
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    await new Promise(r => setTimeout(r, 600));
    result = await chrome.tabs.sendMessage(tab.id, { type: 'SCAN' });
  } catch (e) {
    chrome.runtime.onMessage.removeListener(progressListener);
    showState('ready');
    alert('Error: ' + e.message + '\n\nMake sure you are on a YouTube playlist page and the page has fully loaded.');
    return;
  }

  chrome.runtime.onMessage.removeListener(progressListener);

  if (!result || result.error) {
    showState('ready');
    alert('Scan error: ' + (result?.error || 'Unknown error'));
    return;
  }

  if (!result.duplicates || result.duplicates.length === 0) {
    showState('clean');
    return;
  }

  // Show results
  document.getElementById('dup-count').textContent = result.removeVideoIds.length;

  const list = document.getElementById('dup-list');
  list.innerHTML = '';
  result.duplicates.forEach(d => {
    const item = document.createElement('div');
    item.className = 'duplicate-item';
    item.innerHTML = `
      <img class="dup-thumb" src="https://i.ytimg.com/vi/${d.videoId}/default.jpg" onerror="this.style.background='#333'"/>
      <div class="dup-info">
        <div class="dup-title">${escapeHtml(d.title)}</div>
        <div class="dup-count">× ${d.count} copies — removing ${d.count - 1} extra</div>
      </div>
    `;
    list.appendChild(item);
  });

  showState('results');
  window._scanResult = result;
}

async function removeDuplicates() {
  const result = window._scanResult;
  if (!result) return;

  const btn = document.getElementById('btn-remove');
  btn.disabled = true;
  btn.textContent = '⏳ Removing… (do not close this popup)';

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];

  try {
    const response = await chrome.tabs.sendMessage(tab.id, {
      type: 'REMOVE',
      toRemove: result.toRemove,
      removeVideoIds: result.removeVideoIds
    });

    const removed = response?.removed ?? 0;
    const attempted = response?.attempted ?? result.removeVideoIds.length;

    if (response && response.success) {
      const partial = removed < attempted;
      const entryWord = removed === 1 ? 'entry' : 'entries';
      document.getElementById('done-msg').textContent = partial
        ? `Removed ${removed} of ${attempted} duplicate entries. Some could not be removed — refresh the page and scan again.`
        : `Removed ${removed} duplicate ${entryWord}. Refresh the page to confirm.`;
      showState('done');
    } else {
      btn.disabled = false;
      btn.textContent = '🗑 Remove All Duplicates';
      alert('Removal failed: ' + (response?.error || 'Make sure you own this playlist.'));
    }
  } catch (e) {
    btn.disabled = false;
    btn.textContent = '🗑 Remove All Duplicates';
    alert('Error: ' + e.message);
  }
}

function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Boot — show loading first, then check
document.addEventListener('DOMContentLoaded', async () => {
  // Show a safe default immediately so popup isn't blank
  showState('not-playlist');

  const onPlaylist = await checkCurrentTab();
  showState(onPlaylist ? 'ready' : 'not-playlist');

  document.getElementById('btn-scan').addEventListener('click', scanPlaylist);
  document.getElementById('btn-remove').addEventListener('click', removeDuplicates);
  document.getElementById('btn-reset').addEventListener('click', async () => {
    const onPlaylist = await checkCurrentTab();
    showState(onPlaylist ? 'ready' : 'not-playlist');
    window._scanResult = null;
  });
});

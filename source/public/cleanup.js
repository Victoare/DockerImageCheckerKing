// =========================================================================
// Image cleanup (settings modal section)
//
// The server decides whether the feature exists at all (IMAGE_CLEANUP=off
// hides the whole section). The auto toggle is saved with the modal's Save;
// "Clean up now" acts immediately, after a second confirming click.
// =========================================================================
var cleanupState = { enabled: false, loaded: false, confirmTimer: null };

function fmtCleanupBytes(n) {
  var u = ['B', 'KB', 'MB', 'GB', 'TB'];
  var i = 0, v = n || 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (i === 0 ? v : v.toFixed(1)) + ' ' + u[i];
}

function loadCleanupSection() {
  var section = document.getElementById('cleanupSection');
  var summary = document.getElementById('cleanupSummary');
  var btn = document.getElementById('cleanupRunBtn');
  resetCleanupConfirm();
  cleanupState.loaded = false;
  summary.textContent = 'Scanning…';
  btn.disabled = true;
  document.getElementById('cleanupList').innerHTML = '';
  fetch('/api/image-cleanup')
    .then(function (r) { return r.json(); })
    .then(function (d) {
      cleanupState.enabled = d.mode && d.mode !== 'off';
      section.style.display = cleanupState.enabled ? '' : 'none';
      if (!cleanupState.enabled) return;
      document.getElementById('cleanupAuto').checked = !!d.autoCleanup;
      cleanupState.loaded = true;
      if (d.error) { summary.textContent = 'Could not scan images: ' + d.error; return; }
      renderCleanupCandidates(d);
    })
    .catch(function (e) {
      section.style.display = 'none';
      cleanupState.enabled = false;
      console.warn('Image cleanup status unavailable:', e);
    });
}

function renderCleanupCandidates(d) {
  var summary = document.getElementById('cleanupSummary');
  var btn = document.getElementById('cleanupRunBtn');
  var list = document.getElementById('cleanupList');
  if (!d.count) {
    summary.textContent = 'Nothing to remove.';
    btn.disabled = true;
  } else {
    summary.innerHTML = '<b>' + d.count + '</b> old image' + (d.count === 1 ? '' : 's') +
      ' · up to <b>' + esc(fmtCleanupBytes(d.totalBytes)) + '</b> reclaimable';
    btn.disabled = false;
  }
  var html = '';
  (d.repos || []).forEach(function (r) {
    if (!r.remove.length) return;
    var bytes = r.remove.reduce(function (s, i) { return s + i.size; }, 0);
    html += '<div class="cleanup-row">' +
      '<span class="cleanup-repo" title="' + esc(r.repo) + '">' + esc(r.repo.replace(/^docker\.io\/(library\/)?/, '')) + '</span>' +
      '<span class="cleanup-counts">' + r.remove.length + ' to remove · ' + esc(fmtCleanupBytes(bytes)) + ' · 1 kept</span>' +
      '</div>';
  });
  list.innerHTML = html;
}

function toggleCleanupInfo() {
  var info = document.getElementById('cleanupInfo');
  var btn = document.getElementById('cleanupInfoBtn');
  info.hidden = !info.hidden;
  btn.setAttribute('aria-expanded', String(!info.hidden));
  btn.classList.toggle('active', !info.hidden);
}

function resetCleanupConfirm() {
  var btn = document.getElementById('cleanupRunBtn');
  if (cleanupState.confirmTimer) { clearTimeout(cleanupState.confirmTimer); cleanupState.confirmTimer = null; }
  btn.classList.remove('confirming');
  btn.textContent = 'Clean up now';
}

function runImageCleanup() {
  var btn = document.getElementById('cleanupRunBtn');
  // First click arms the button; a second one within a few seconds runs it.
  if (!btn.classList.contains('confirming')) {
    btn.classList.add('confirming');
    btn.textContent = 'Click again to remove';
    cleanupState.confirmTimer = setTimeout(resetCleanupConfirm, 4000);
    return;
  }
  resetCleanupConfirm();
  btn.disabled = true;
  btn.textContent = 'Cleaning up…';
  addLog('Image cleanup started…', 'info');
  fetch('/api/image-cleanup', { method: 'POST' })
    .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status)); return d; }); })
    .then(function (d) {
      (d.log || []).forEach(function (l) { addLog(l.msg, l.type); });
      addLog('Image cleanup done: ' + d.removed + ' removed' + (d.skipped ? ', ' + d.skipped + ' skipped' : '') +
        ', up to ' + fmtCleanupBytes(d.freedBytes) + ' freed.', d.skipped ? 'warn' : 'ok');
    })
    .catch(function (e) { addLog('Image cleanup failed: ' + e.message, 'error'); })
    .then(function () { btn.textContent = 'Clean up now'; loadCleanupSection(); });
}

// Called by saveSettings(); resolves immediately when there is nothing to save.
function saveCleanupSettings() {
  if (!cleanupState.enabled || !cleanupState.loaded) return Promise.resolve();
  return fetch('/api/image-cleanup/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ autoCleanup: document.getElementById('cleanupAuto').checked })
  }).then(function (r) {
    return r.json().then(function (d) { if (!r.ok) throw new Error('Image cleanup: ' + (d.error || r.status)); });
  });
}

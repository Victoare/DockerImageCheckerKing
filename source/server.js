const express = require('express');
const path = require('path');

const { resultStore, rateLimitStore, appendActivityLog, loadUpdateLogs, resolveStaleUpdateLogs } = require('./store');
const { dockerApi } = require('./docker');
const { parseImageReference, fetchRemoteDigest, localDigestsOf, pickLocalDigest, isSamePlatformImage, httpsGet } = require('./registry');
const { resolveVersion, pruneVersions } = require('./versions');
const {
  TELEGRAM_BOT_TOKEN, DEFAULT_TELEGRAM_TEMPLATE,
  loadTelegramConfig, saveTelegramConfig,
  loadTelegramTemplate, saveTelegramTemplate, renderTelegramTemplate,
  sendTelegramMessage, sendTelegramNotifications,
  loadContainerNotify, saveContainerNotify, getNotifyInfo,
  templateDefault
} = require('./telegram');
const { activeUpdates, runUpdate, queuePosition } = require('./updater');
const { renderMetrics, recordCheckDuration } = require('./metrics');
const { cleanupEnabled, loadCleanupSettings, saveCleanupSettings, findCleanupCandidates, runCleanup } = require('./cleanup');

const app = express();
const PORT = process.env.PORT || 8080;

app.use(express.json());

// ---------------------------------------------------------------------------
// Shared check logic (used by both SSE endpoint and auto-check)
// ---------------------------------------------------------------------------
async function runCheck(includeStopped, { onTotal, onProgress, onResult } = {}) {
  // Load previous results: the digests drive update-event logging.
  let prevDigests = {};
  try {
    const prev = resultStore.load();
    if (prev && prev.results) {
      for (const r of prev.results) prevDigests[r.container] = r.remoteDigest;
    }
  } catch { /* no previous cache */ }

  const containerList = await dockerApi('GET', `/containers/json?all=${includeStopped}`);
  if (onTotal) onTotal({ count: containerList.length });
  const remoteCache = {};
  const digestsInUse = new Set();
  const results = [];
  // Image digest + container id per container, so a past update failure can be
  // retired once the container has moved on by other means.
  const fingerprints = [];
  for (let i = 0; i < containerList.length; i++) {
    const ctr = containerList[i];
    const name = (ctr.Names && ctr.Names[0]) ? ctr.Names[0].replace(/^\//, '') : ctr.Id.substring(0, 12);
    const image = ctr.Image;
    if (onProgress) onProgress({ index: i, total: containerList.length, container: name, image });
    const parsed = parseImageReference(image);
    if (!parsed) {
      const row = { container: name, image, state: ctr.State, status: ctr.Status, registry: '-', tag: '-', result: 'Pinned', localDigest: '-', remoteDigest: '-', ...getNotifyInfo(name, ctr.State) };
      fingerprints.push({ container: name, localDigest: null, containerId: ctr.Id });
      results.push(row); if (onResult) onResult(row); continue;
    }
    let localImage = null;
    let localDigests = [];
    const extractFromInspect = (inspect) => {
      localImage = inspect;
      localDigests = localDigestsOf(inspect);
    };
    try {
      extractFromInspect(await dockerApi('GET', `/images/${encodeURIComponent(image)}/json`));
    } catch (e) {
      try {
        extractFromInspect(await dockerApi('GET', `/images/${ctr.ImageID}/json`));
      } catch (e2) { console.warn(`[check] Could not inspect image for ${name}:`, e2.message); }
    }
    let remote, fromCache = false;
    if (remoteCache.hasOwnProperty(parsed.cacheKey)) {
      remote = remoteCache[parsed.cacheKey]; fromCache = true;
    } else {
      remote = { registry: parsed.registry, digest: await fetchRemoteDigest(parsed.registry, parsed.repo, parsed.tag) };
      // Some registries only mirror; fall back to Docker Hub for the same repo.
      if (remote.digest === null && parsed.registry !== 'docker.io') {
        const digest = await fetchRemoteDigest('docker.io', parsed.repo, parsed.tag);
        if (digest) remote = { registry: 'docker.io', digest };
      }
      remoteCache[parsed.cacheKey] = remote;
    }
    const remoteDigest = remote.digest;
    const localDigest = pickLocalDigest(localDigests, remoteDigest);
    let result = 'Unknown';
    if (remoteDigest === null) result = 'Unknown';
    else if (localDigest === null) result = 'NoLocalDigest';
    else if (localDigest === remoteDigest) result = 'UpToDate';
    // The index moved, but maybe only for architectures this host does not run.
    else if (await isSamePlatformImage(remote.registry, parsed.repo, localDigest, remoteDigest, localImage)) result = 'UpToDate';
    else result = 'Outdated';

    const none = { version: null, source: null };
    const local = localImage ? await resolveVersion(remote.registry, parsed.repo, localDigests, localImage) : none;
    // Up to date means the very same image, so only other rows need a lookup.
    const available = result === 'UpToDate' ? local
      : remoteDigest ? await resolveVersion(remote.registry, parsed.repo, [remoteDigest]) : none;
    for (const d of [...localDigests, remoteDigest]) if (d) digestsInUse.add(d);

    const row = { container: name, image, state: ctr.State, status: ctr.Status, registry: parsed.registry, tag: parsed.tag, result, localDigest: localDigest || '-', remoteDigest: remoteDigest || '-', localVersion: local.version || '-', remoteVersion: available.version || '-', localVersionSource: local.source, remoteVersionSource: available.source, cached: fromCache, ...getNotifyInfo(name, ctr.State) };
    // Same pick as captureContainerFingerprint(), independent of the remote side.
    fingerprints.push({ container: name, localDigest: localDigests[0] || null, containerId: ctr.Id });
    results.push(row); if (onResult) onResult(row);
  }
  resolveStaleUpdateLogs(fingerprints);
  if (includeStopped) pruneVersions(digestsInUse);
  const timestamp = new Date().toISOString();
  resultStore.save({ timestamp, results });
  const outdatedResults = results.filter(r => r.result === 'Outdated');
  appendActivityLog({ type: 'check', checked: results.length, outdated: outdatedResults.length });
  for (const r of outdatedResults) {
    if (prevDigests[r.container] !== r.remoteDigest) {
      appendActivityLog({ type: 'update-event', container: r.container, image: r.image, state: r.state, localDigest: r.localDigest, remoteDigest: r.remoteDigest });
    }
  }
  return { timestamp, results };
}

// ---------------------------------------------------------------------------
// Only one check may be in flight at a time.
//
// A manual check started while the auto-check is running would race it on
// last-result.json (one run's results silently lost), and both runs would send
// their own Telegram notifications for the same outdated containers. A second
// caller therefore attaches to the running check instead of starting its own:
// it gets the rows produced so far replayed, then follows along live.
// ---------------------------------------------------------------------------
let checkInFlight = null;

function runCheckExclusive(includeStopped, handlers = {}) {
  if (checkInFlight) {
    const run = checkInFlight;
    if (handlers.onTotal && run.total !== null) handlers.onTotal({ count: run.total });
    if (handlers.onResult) for (const row of run.produced) handlers.onResult(row);
    run.subscribers.add(handlers);
    return run.promise.finally(() => run.subscribers.delete(handlers));
  }

  const run = { total: null, produced: [], subscribers: new Set([handlers]) };
  const fanout = (name, arg) => {
    for (const sub of run.subscribers) {
      try { if (sub[name]) sub[name](arg); } catch (e) { console.warn('[check] Subscriber failed:', e.message); }
    }
  };

  const startedAt = Date.now();
  run.promise = (async () => {
    try {
      const result = await runCheck(includeStopped, {
        onTotal: (t) => { run.total = t.count; fanout('onTotal', t); },
        onProgress: (p) => fanout('onProgress', p),
        onResult: (r) => { run.produced.push(r); fanout('onResult', r); }
      });
      // Notifications belong to the run, not to whoever asked for it — sending
      // them per caller would deliver one message per attached client.
      sendTelegramNotifications(result.results).catch(e => console.warn('[telegram] Notification error:', e.message));
      recordCheckDuration((Date.now() - startedAt) / 1000);
      return result;
    } finally {
      checkInFlight = null;
    }
  })();

  checkInFlight = run;
  return run.promise;
}

app.get('/api/check', async (req, res) => {
  const includeStopped = req.query.includeStopped === 'true';
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  try {
    const result = await runCheckExclusive(includeStopped, {
      onTotal: (t) => send('total', t),
      onProgress: (p) => send('progress', p),
      onResult: (r) => send('result', r)
    });
    scheduleNextAutoCheck();
    send('done', { total: result.results.length });
  } catch (err) { send('error', { message: err.message }); }
  res.end();
});

// Telegram API endpoints
app.get('/api/telegram/config', (_req, res) => {
  // hasToken is derived, not stored — copy so it does not end up in the file.
  res.json({ ...loadTelegramConfig(), hasToken: !!TELEGRAM_BOT_TOKEN });
});

app.post('/api/telegram/config', (req, res) => {
  const config = req.body;
  if (!config || !Array.isArray(config.chats)) return res.status(400).json({ error: 'Invalid config' });
  // The client echoes back the derived token flags; they are not config.
  delete config.hasToken;
  delete config._hasToken;
  saveTelegramConfig(config);
  res.json({ ok: true });
});

app.post('/api/telegram/test', async (req, res) => {
  const { chatId } = req.body;
  if (!chatId) return res.status(400).json({ error: 'chatId required' });
  if (!TELEGRAM_BOT_TOKEN) return res.status(500).json({ error: 'TELEGRAM_BOT_TOKEN not configured' });
  try {
    const template = loadTelegramTemplate();
    const mockRow = { container: 'my-awesome-app', image: 'nginx:latest', registry: 'docker.io', tag: 'latest', state: 'running', status: 'Up 3 days', localDigest: 'sha256:abc123...', remoteDigest: 'sha256:def456...' };
    const text = renderTelegramTemplate(template, mockRow);
    const result = await sendTelegramMessage(chatId, text);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// `kind` selects which of the three messages is being edited: the default
// outdated-container alert, or the success / failure update reports.
app.get('/api/telegram/template', (req, res) => {
  const kind = req.query.kind || 'outdated';
  res.json({ kind, template: loadTelegramTemplate(kind), default: templateDefault(kind) });
});

app.post('/api/telegram/template', (req, res) => {
  const { template, kind } = req.body;
  if (typeof template !== 'string') return res.status(400).json({ error: 'template string required' });
  saveTelegramTemplate(template, kind || 'outdated');
  res.json({ ok: true });
});

app.post('/api/telegram/template/send', async (req, res) => {
  const { chatId, template, container } = req.body;
  if (!chatId) return res.status(400).json({ error: 'chatId required' });
  if (!template) return res.status(400).json({ error: 'template required' });
  if (!TELEGRAM_BOT_TOKEN) return res.status(500).json({ error: 'TELEGRAM_BOT_TOKEN not configured' });
  let row;
  if (container) {
    try {
      const cache = resultStore.load();
      row = cache && cache.results && cache.results.find(r => r.container === container);
    } catch {}
  }
  if (!row) {
    row = { container: 'my-awesome-app', image: 'nginx:latest', registry: 'docker.io', tag: 'latest', state: 'running', status: 'Up 3 days', localDigest: 'sha256:abc123...', remoteDigest: 'sha256:def456...' };
  }
  try {
    // Update templates carry timing tokens a cached row does not have; fill in
    // plausible values so a test send is not full of blanks.
    const preview = {
      startedAt: new Date(Date.now() - 150000).toLocaleString(),
      finishedAt: new Date().toLocaleString(),
      error: 'Docker request timeout after 600s of silence: POST /images/create',
      ...row
    };
    const text = renderTelegramTemplate(template, preview);
    const result = await sendTelegramMessage(chatId, text);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/telegram/discover', async (_req, res) => {
  if (!TELEGRAM_BOT_TOKEN) return res.status(400).json({ error: 'TELEGRAM_BOT_TOKEN not configured' });
  try {
    const updatesRes = await httpsGet(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?limit=100`);
    if (updatesRes.statusCode !== 200) return res.status(500).json({ error: 'Telegram API error' });
    const data = JSON.parse(updatesRes.body);
    if (!data.ok) return res.status(500).json({ error: data.description || 'Unknown error' });

    const seen = {};
    for (const update of (data.result || [])) {
      const msg = update.message || update.my_chat_member && update.my_chat_member.chat;
      const chat = msg && (msg.chat || msg);
      if (!chat || !chat.id) continue;
      if (seen[chat.id]) continue;
      seen[chat.id] = {
        chatId: String(chat.id),
        name: chat.title || chat.first_name || chat.username || '',
        type: chat.type || 'unknown'
      };
    }
    res.json(Object.values(seen));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/container-notify', (_req, res) => {
  res.json(loadContainerNotify());
});

app.get('/api/container-notify/:container', (req, res) => {
  const all = loadContainerNotify();
  res.json(all[req.params.container] || null);
});

app.post('/api/container-notify/:container', (req, res) => {
  const all = loadContainerNotify();
  all[req.params.container] = req.body;
  saveContainerNotify(all);
  res.json({ ok: true });
});

app.delete('/api/container-notify/:container', (req, res) => {
  const all = loadContainerNotify();
  delete all[req.params.container];
  saveContainerNotify(all);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Global SSE event bus (for pushing auto-check results to all connected clients)
// ---------------------------------------------------------------------------
const eventClients = [];

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.write(':ok\n\n');
  eventClients.push(res);
  const keepalive = setInterval(() => {
    try { res.write(': keepalive\n\n'); } catch { /* disconnected */ }
  }, 25000);
  req.on('close', () => {
    clearInterval(keepalive);
    const idx = eventClients.indexOf(res);
    if (idx !== -1) eventClients.splice(idx, 1);
  });
});

function broadcastEvent(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of eventClients) {
    try { client.write(payload); } catch { /* disconnected */ }
  }
}

// ---------------------------------------------------------------------------
// Auto-check scheduler
// ---------------------------------------------------------------------------
const AUTO_CHECK_FAST_MINUTES = parseInt(process.env.AUTO_CHECK_FAST_MINUTES, 10) || 60;
const AUTO_CHECK_SLOW_MINUTES = parseInt(process.env.AUTO_CHECK_MINUTES, 10) || 360;
const AUTO_CHECK_FAST = AUTO_CHECK_FAST_MINUTES * 60 * 1000;
const AUTO_CHECK_SLOW = AUTO_CHECK_SLOW_MINUTES * 60 * 1000;
let nextAutoCheckTime = null;
let autoCheckTimer = null;

function getAutoCheckInterval() {
  const dh = rateLimitStore.load()['docker.io'];
  if (dh && dh.limit && dh.remaining !== null) {
    const pct = dh.remaining / dh.limit;
    if (pct >= 0.8) {
      console.log(`[auto-check] Rate limit healthy (${dh.remaining}/${dh.limit}), using fast interval (${AUTO_CHECK_FAST_MINUTES}m)`);
      return AUTO_CHECK_FAST;
    }
    console.log(`[auto-check] Rate limit low (${dh.remaining}/${dh.limit}), using slow interval (${AUTO_CHECK_SLOW_MINUTES}m)`);
    return AUTO_CHECK_SLOW;
  }
  return AUTO_CHECK_FAST;
}

function scheduleNextAutoCheck() {
  if (autoCheckTimer) clearTimeout(autoCheckTimer);

  const interval = getAutoCheckInterval();

  let lastCheckTime = null;
  try {
    const cache = resultStore.load();
    if (cache && cache.timestamp) lastCheckTime = new Date(cache.timestamp).getTime();
  } catch { /* no cache yet */ }

  const now = Date.now();
  let delay;
  if (lastCheckTime && (lastCheckTime + interval) > now) {
    delay = (lastCheckTime + interval) - now;
  } else {
    delay = 30000;
  }

  nextAutoCheckTime = new Date(now + delay).toISOString();
  console.log(`Next auto-check scheduled at ${nextAutoCheckTime}`);

  autoCheckTimer = setTimeout(async () => {
    console.log('Running auto-check…');
    broadcastEvent('auto-check-start', {});
    try {
      const autoResult = await runCheckExclusive(true);
      console.log('Auto-check complete.');
      broadcastEvent('auto-check-done', { timestamp: autoResult.timestamp, count: autoResult.results.length });
    } catch (e) {
      console.error('Auto-check failed:', e.message);
      broadcastEvent('auto-check-done', { error: e.message });
    }
    scheduleNextAutoCheck();
  }, delay);
}

app.get('/api/next-check', (_req, res) => {
  res.json({ nextAutoCheck: nextAutoCheckTime, intervalMs: getAutoCheckInterval(), fastMinutes: AUTO_CHECK_FAST_MINUTES, slowMinutes: AUTO_CHECK_SLOW_MINUTES });
});

app.get('/api/rate-limits', (_req, res) => {
  res.json(rateLimitStore.load());
});

app.get('/api/last-result', (_req, res) => {
  const cache = resultStore.load();
  if (!cache) return res.json(null);
  // Copy the rows: the store hands out its cached object, and mutating it here
  // would write the notify flags back to disk on the next save.
  const results = (cache.results || []).map(row => ({ ...row, ...getNotifyInfo(row.container, row.state) }));
  res.json({ ...cache, results });
});

// ---------------------------------------------------------------------------
// Image cleanup (see cleanup.js). With IMAGE_CLEANUP=off the GET only reports
// the mode, so the UI can hide the section, and every write is refused.
// ---------------------------------------------------------------------------
app.get('/api/image-cleanup', async (_req, res) => {
  const settings = loadCleanupSettings();
  if (!cleanupEnabled()) return res.json(settings);
  try {
    res.json({ ...settings, ...(await findCleanupCandidates()) });
  } catch (e) {
    res.status(500).json({ ...settings, error: e.message });
  }
});

app.post('/api/image-cleanup/settings', (req, res) => {
  if (!cleanupEnabled()) return res.status(403).json({ error: 'Image cleanup is disabled (IMAGE_CLEANUP=off)' });
  const autoCleanup = req.body && req.body.autoCleanup;
  if (typeof autoCleanup !== 'boolean') return res.status(400).json({ error: 'autoCleanup boolean required' });
  if (!saveCleanupSettings({ autoCleanup })) return res.status(500).json({ error: 'Could not save the setting' });
  res.json({ ok: true, ...loadCleanupSettings() });
});

app.post('/api/image-cleanup', async (_req, res) => {
  if (!cleanupEnabled()) return res.status(403).json({ error: 'Image cleanup is disabled (IMAGE_CLEANUP=off)' });
  try {
    const lines = [];
    const result = await runCleanup({ trigger: 'manual', log: (msg, type) => lines.push({ msg, type }) });
    console.log(`[cleanup] Manual cleanup: ${result.removed} removed, ${result.skipped} skipped.`);
    res.json({ ok: true, ...result, log: lines });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Prometheus scrape target. Reads the cache only — see metrics.js.
app.get('/metrics', (_req, res) => {
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  res.send(renderMetrics());
});

app.get('/api/version', (_req, res) => res.json({ version: process.env.BUILD_VERSION || 'dev' }));

app.get('/api/update-logs', (_req, res) => res.json(loadUpdateLogs()));

app.get('/api/update-status', (_req, res) => {
  const status = {};
  for (const [name, state] of Object.entries(activeUpdates)) {
    status[name] = { status: state.status, image: state.image, queuePosition: queuePosition(name) };
  }
  res.json(status);
});

app.post('/api/update/:container', async (req, res) => {
  const name = req.params.container;
  const existing = activeUpdates[name];
  if (existing && (existing.status === 'running' || existing.status === 'queued')) {
    return res.status(409).json({ error: existing.status === 'queued' ? 'Update queued for retry' : 'Update in progress' });
  }
  let image = req.body && req.body.image;
  if (!image) {
    try {
      const ctrs = await dockerApi('GET', '/containers/json?all=true');
      const ctr = ctrs.find(c => c.Names && c.Names.some(n => n.replace(/^\//, '') === name));
      if (!ctr) return res.status(404).json({ error: 'Container not found' });
      image = ctr.Image;
    } catch (e) { return res.status(500).json({ error: e.message }); }
  }
  activeUpdates[name] = { image, status: 'running', startedAt: new Date().toISOString(), log: [], clients: [] };
  res.json({ ok: true, container: name, image });
  runUpdate(name, image);
});

app.get('/api/update/:container/stream', (req, res) => {
  const name = req.params.container, state = activeUpdates[name];
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (!state) { res.write(`event: status\ndata: ${JSON.stringify({ status: 'none' })}\n\n`); res.end(); return; }
  for (const line of state.log) res.write(`event: log\ndata: ${JSON.stringify(line)}\n\n`);
  // 'running' and 'queued' are both live: the client stays attached and is told
  // which one it is, so a reconnect lands on the right row animation.
  if (state.status !== 'running' && state.status !== 'queued') {
    res.write(`event: status\ndata: ${JSON.stringify({ status: state.status })}\n\n`); res.end(); return;
  }
  res.write(`event: status\ndata: ${JSON.stringify({ status: state.status, queuePosition: queuePosition(name) })}\n\n`);
  state.clients.push(res);
  req.on('close', () => { if (state.clients) { const idx = state.clients.indexOf(res); if (idx !== -1) state.clients.splice(idx, 1); } });
});

// The app ships as plain files with no build step, so a new image would
// otherwise keep serving whatever the browser cached. no-cache does not mean
// "don't cache" — it means "revalidate first", so unchanged files still come
// back as a cheap 304.
app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  setHeaders(res, filePath) {
    if (/\.(html|js|css)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
  }
}));
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Docker Image Checker running on http://0.0.0.0:${PORT}`);
  scheduleNextAutoCheck();
});

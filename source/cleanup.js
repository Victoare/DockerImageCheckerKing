// ---------------------------------------------------------------------------
// Image cleanup: removes the old image versions a Clone & Swap leaves behind.
//
// A pull moves the tag to the new image; the previous one stays on disk as a
// dangling (<none>:<none>) image, and nothing ever removes it. Over enough
// updates these pile up into gigabytes.
//
// What counts as removable, per repository of a watched container:
//   - the image is dangling: it has no tag left (a tagged image is never touched)
//   - its RepoDigests still name that repository (that is how an old version is
//     told apart from an unrelated dangling image, e.g. a build leftover)
//   - no container uses it, running or stopped
//   - it is not the newest such image: that one is kept as the previous
//     version, so a rollback stays possible without a pull
// Images are deleted without force, so the daemon itself refuses anything still
// referenced; such a refusal is logged and skipped, never retried harder.
// ---------------------------------------------------------------------------
const path = require('path');
const { createJsonStore, DATA_DIR, appendActivityLog } = require('./store');
const { dockerApi } = require('./docker');
const { parseImageReference } = require('./registry');

// off    — the feature does not exist: no UI, endpoints refuse, nothing is deleted
// manual — the cleanup button is available; automatic cleanup defaults to off
// auto   — same, but automatic cleanup after an update defaults to on
// The setting saved from the UI wins over the manual/auto default once it exists.
const CLEANUP_MODES = ['off', 'manual', 'auto'];
const IMAGE_CLEANUP = (() => {
  const raw = (process.env.IMAGE_CLEANUP || 'manual').trim().toLowerCase();
  if (CLEANUP_MODES.includes(raw)) return raw;
  console.warn(`[cleanup] Unknown IMAGE_CLEANUP value "${process.env.IMAGE_CLEANUP}", using "manual".`);
  return 'manual';
})();

const cleanupSettingsStore = createJsonStore(path.join(DATA_DIR, 'image-cleanup.json'), () => ({}));

function cleanupEnabled() {
  return IMAGE_CLEANUP !== 'off';
}

function loadCleanupSettings() {
  if (!cleanupEnabled()) return { mode: 'off', autoCleanup: false };
  const saved = cleanupSettingsStore.load();
  const autoCleanup = typeof saved.autoCleanup === 'boolean' ? saved.autoCleanup : IMAGE_CLEANUP === 'auto';
  return { mode: IMAGE_CLEANUP, autoCleanup };
}

function saveCleanupSettings({ autoCleanup }) {
  return cleanupSettingsStore.save({ autoCleanup: !!autoCleanup });
}

// "nginx", "docker.io/library/nginx:latest" and "nginx@sha256:…" all name the
// same repository; compare them as registry/repo.
function repoKey(reference) {
  const name = reference.split('@')[0];
  const parsed = parseImageReference(name);
  return parsed ? `${parsed.registry}/${parsed.repo}` : null;
}

function isDangling(img) {
  const tags = (img.RepoTags || []).filter(t => t !== '<none>:<none>');
  return tags.length === 0;
}

// Works out what a cleanup would remove, without removing anything.
// `onlyRepos` (array of repo keys) narrows it to those repositories.
async function findCleanupCandidates({ onlyRepos = null } = {}) {
  const [containers, images] = await Promise.all([
    dockerApi('GET', '/containers/json?all=true'),
    dockerApi('GET', '/images/json')
  ]);

  const usedIds = new Set(containers.map(c => c.ImageID).filter(Boolean));
  const imagesById = new Map(images.map(img => [img.Id, img]));

  // The repositories of watched containers. A container whose tag has already
  // moved on reports its image by id, so its image's digests are read as well.
  const watched = new Set();
  for (const ctr of containers) {
    const fromName = ctr.Image && !ctr.Image.startsWith('sha256:') ? repoKey(ctr.Image) : null;
    if (fromName) watched.add(fromName);
    const img = imagesById.get(ctr.ImageID);
    for (const d of (img && img.RepoDigests) || []) {
      const k = repoKey(d);
      if (k) watched.add(k);
    }
  }
  const repos = onlyRepos ? [...watched].filter(r => onlyRepos.includes(r)) : [...watched];

  const keepIds = new Set();
  const byRepo = [];
  for (const repo of repos.sort()) {
    const old = images
      .filter(img => isDangling(img) && !usedIds.has(img.Id))
      .filter(img => (img.RepoDigests || []).some(d => repoKey(d) === repo))
      .sort((a, b) => (b.Created || 0) - (a.Created || 0));
    if (!old.length) continue;
    const [kept, ...remove] = old;
    keepIds.add(kept.Id);
    byRepo.push({ repo, kept: describe(kept), remove: remove.map(describe) });
  }

  // An image that names several repositories may be the kept one in any of
  // them; it is then kept, full stop.
  for (const entry of byRepo) entry.remove = entry.remove.filter(i => !keepIds.has(i.id));
  const seen = new Set();
  let totalBytes = 0, count = 0;
  for (const entry of byRepo) {
    for (const i of entry.remove) {
      if (seen.has(i.id)) continue;
      seen.add(i.id); count++; totalBytes += i.size;
    }
  }
  return { repos: byRepo, count, totalBytes };
}

function describe(img) {
  return {
    id: img.Id,
    shortId: img.Id.replace(/^sha256:/, '').substring(0, 12),
    created: img.Created ? new Date(img.Created * 1000).toISOString() : null,
    size: img.Size || 0
  };
}

function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = n || 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (i === 0 ? v : v.toFixed(1)) + ' ' + u[i];
}

// One cleanup at a time: a manual run and an automatic one after an update
// would otherwise race to delete the same images.
let cleanupChain = Promise.resolve();

// Removes what findCleanupCandidates() reports. `log(msg, type)` receives a
// line per image; the summary is returned. Never throws for a single image.
function runCleanup({ onlyRepos = null, trigger = 'manual', log = () => {} } = {}) {
  const run = cleanupChain.then(async () => {
    const plan = await findCleanupCandidates({ onlyRepos });
    const result = { removed: 0, skipped: 0, freedBytes: 0, items: [] };
    const done = new Set();
    for (const entry of plan.repos) {
      for (const img of entry.remove) {
        if (done.has(img.id)) continue;
        done.add(img.id);
        let status = null;
        try {
          status = await dockerApi('DELETE', `/images/${encodeURIComponent(img.id)}`, { timeout: 120000 });
        } catch (e) {
          log(`Could not remove old image ${img.shortId} of ${entry.repo}: ${e.message}`, 'warn');
          result.skipped++; result.items.push({ repo: entry.repo, ...img, outcome: 'error' });
          continue;
        }
        if (status === 200 || status === 404) {
          // 404: already gone (removed by someone else in the meantime) — the goal is met.
          result.removed++;
          if (status === 200) result.freedBytes += img.size;
          result.items.push({ repo: entry.repo, ...img, outcome: 'removed' });
          log(`Removed old image ${img.shortId} of ${entry.repo} (${fmtBytes(img.size)}).`, 'ok');
        } else {
          // 409: still referenced (a container, or a tag added since). Respected.
          result.skipped++;
          result.items.push({ repo: entry.repo, ...img, outcome: 'in-use' });
          log(`Skipped old image ${img.shortId} of ${entry.repo}: the daemon refused (HTTP ${status}), it is still referenced.`, 'warn');
        }
      }
    }
    if (result.removed || result.skipped) {
      appendActivityLog({ type: 'image-cleanup', trigger, removed: result.removed, skipped: result.skipped, freedBytes: result.freedBytes });
    }
    return result;
  });
  cleanupChain = run.catch(() => {});
  return run;
}

module.exports = {
  IMAGE_CLEANUP, cleanupEnabled,
  loadCleanupSettings, saveCleanupSettings,
  findCleanupCandidates, runCleanup,
  repoKey, fmtBytes
};

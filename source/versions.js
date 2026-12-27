// ---------------------------------------------------------------------------
// Which version is this image?
//
// Many images carry no version label, so several sources are tried, the most
// trustworthy first:
//   env      the variable named after the image (nginx -> NGINX_VERSION)
//   label    the usual version labels
//   tag      a version tag in the registry that points at the same digest
//   created  the build date, when nothing names a version
// ---------------------------------------------------------------------------
const path = require('path');

const { DATA_DIR, createJsonStore } = require('./store');
const { pickVersionLabel, httpsGet, resolveManifestRequest, fetchRemoteConfig } = require('./registry');

// What a digest contains never changes, so an answer is kept as long as some
// container still refers to it. That is also what names the old version of an
// outdated container once its tag has moved on. Only the build date fallback
// is retried: the version tag may be pushed later than `latest`.
const versionStore = createJsonStore(path.join(DATA_DIR, 'versions.json'), () => ({}));
const FALLBACK_RETRY_MS = 24 * 3600 * 1000;

const TAG_PAGE_SIZE = 100;
const TAG_MAX_PAGES = 3;

// Images whose version variable is not called after the image itself.
const ENV_PREFIX_ALIASES = { postgres: 'PG' };

const baseName = (repo) => repo.split('/').pop().toLowerCase();

// Only the variable that belongs to the image counts: a Node app inherits
// NODE_VERSION from its base image, and that is not the version of the app.
function versionFromEnv(repo, env) {
  const name = baseName(repo);
  const prefix = ENV_PREFIX_ALIASES[name] || name.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  const entry = (env || []).find(e => e.startsWith(`${prefix}_VERSION=`));
  if (!entry) return null;
  const value = entry.slice(entry.indexOf('=') + 1).trim()
    .replace(/^\d+:/, '')            // Debian epoch
    .replace(/-\d+\.pgdg.*$/, '');   // PostgreSQL package suffix
  return /\d/.test(value) ? value : null;
}

// Ubuntu labels its base image, and every image built on it inherits the label.
function versionFromLabels(repo, labels) {
  if (labels && labels['org.opencontainers.image.ref.name'] === 'ubuntu' && baseName(repo) !== 'ubuntu') {
    const { 'org.opencontainers.image.version': inherited, ...own } = labels;
    return pickVersionLabel(own);
  }
  return pickVersionLabel(labels);
}

// `image` is a daemon inspect result or a registry config blob.
function versionFromImage(repo, image) {
  const config = image.Config || image.config || {};
  const env = versionFromEnv(repo, config.Env);
  if (env) return { version: env, source: 'env' };
  const label = versionFromLabels(repo, config.Labels);
  return label ? { version: label, source: 'label' } : null;
}

function buildDate(image) {
  const date = String((image && (image.Created || image.created)) || '').slice(0, 10);
  // Reproducible builds carry a dummy date such as 1970-01-01 or 1980-01-01.
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= '2010' ? `built ${date}` : null;
}

// ---------------------------------------------------------------------------
// Version tags pointing at the same digest
// ---------------------------------------------------------------------------
async function getJson(url, headers) {
  const res = await httpsGet(url, headers);
  if (res.statusCode !== 200) throw new Error(`tag list HTTP ${res.statusCode}`);
  return JSON.parse(res.body);
}

// Each lister returns one page: { tags: [{ name, digest }], more }
const tagListers = {
  async 'docker.io'(repo, page) {
    const data = await getJson(`https://hub.docker.com/v2/repositories/${repo}/tags?page_size=${TAG_PAGE_SIZE}&page=${page}&ordering=last_updated`);
    return { tags: data.results || [], more: !!data.next };
  },
  async 'quay.io'(repo, page) {
    const data = await getJson(`https://quay.io/api/v1/repository/${repo}/tag/?limit=${TAG_PAGE_SIZE}&page=${page}&onlyActiveTags=true`);
    return { tags: (data.tags || []).map(t => ({ name: t.name, digest: t.manifest_digest })), more: !!data.has_additional };
  }
};

// Google's registries list every digest with its tags in a single response.
async function listGoogleTags(registry, repo) {
  const prep = await resolveManifestRequest(registry, repo, 'latest');
  if (!prep) return { tags: [], more: false };
  const data = await getJson(`https://${registry}/v2/${repo}/tags/list`, prep.headers);
  const tags = [];
  for (const [digest, m] of Object.entries(data.manifest || {})) {
    for (const name of m.tag || []) tags.push({ name, digest });
  }
  return { tags, more: false };
}

function getTagLister(registry) {
  if (tagListers[registry]) return tagListers[registry];
  if (/^(gcr\.io|.*\.gcr\.io|.*-docker\.pkg\.dev)$/.test(registry)) return (repo) => listGoogleTags(registry, repo);
  return null;   // the plain registry API cannot map a digest back to its tags
}

// Number of numeric parts in a leading version: v3.17.0-busybox -> 3, 2 -> 0
function versionParts(tag) {
  const m = tag.match(/^(?:version-|release-)?v?(\d+(?:\.\d+)+)/i);
  return m ? m[1].split('.').length : 0;
}

// The most precise version wins (13.4.1 over 13.4), then the shortest tag.
function pickVersionTag(names) {
  return names.filter(versionParts)
    .sort((a, b) => versionParts(b) - versionParts(a) || a.length - b.length || a.localeCompare(b))[0] || null;
}

async function findVersionTag(registry, repo, digests) {
  const list = getTagLister(registry);
  if (!list) return null;
  const names = [];
  for (let page = 1; page <= TAG_MAX_PAGES; page++) {
    const { tags, more } = await list(repo, page);
    for (const t of tags) if (digests.includes(t.digest)) names.push(t.name);
    if (!more || names.some(n => versionParts(n) >= 3)) break;
  }
  return pickVersionTag(names);
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------
const cacheKey = (registry, repo, digest) => `${registry}/${repo}@${digest}`;

function recall(registry, repo, digests) {
  const cache = versionStore.load();
  const hits = digests.map(d => cache[cacheKey(registry, repo, d)]).filter(Boolean);
  return hits.find(h => h.source !== 'created')
    || hits.find(h => Date.now() - Date.parse(h.checkedAt) < FALLBACK_RETRY_MS)
    || null;
}

function remember(registry, repo, digests, found) {
  const cache = versionStore.load();
  for (const d of digests) cache[cacheKey(registry, repo, d)] = { ...found, checkedAt: new Date().toISOString() };
  versionStore.save(cache);
}

// `digests` are the known digests of one image; `image` is its inspect result,
// or null for an image that only exists in the registry.
// Returns { version, source }, with a null version when nothing is known.
async function resolveVersion(registry, repo, digests, image = null) {
  const own = image && versionFromImage(repo, image);
  if (own) return own;
  // Built locally: there is no registry to ask.
  if (digests.length === 0) return { version: buildDate(image), source: 'created' };

  const cached = recall(registry, repo, digests);
  if (cached) return { version: cached.version, source: cached.source };

  if (!image) {
    image = await fetchRemoteConfig(registry, repo, digests[0]);
    const remote = image && versionFromImage(repo, image);
    if (remote) { remember(registry, repo, digests, remote); return remote; }
  }

  const fallback = { version: buildDate(image), source: 'created' };
  let tag;
  try {
    tag = await findVersionTag(registry, repo, digests);
  } catch (e) {
    console.warn(`[version] Tag lookup failed for ${registry}/${repo}:`, e.message);
    return fallback;   // not remembered, the next check tries again
  }
  const found = tag ? { version: tag, source: 'tag' } : fallback;
  if (tag || image) remember(registry, repo, digests, found);
  return found;
}

// Forget digests no container refers to any more.
function pruneVersions(digestsInUse) {
  const cache = versionStore.load();
  const kept = Object.entries(cache).filter(([key]) => digestsInUse.has(key.slice(key.lastIndexOf('@') + 1)));
  if (kept.length < Object.keys(cache).length) versionStore.save(Object.fromEntries(kept));
}

module.exports = { resolveVersion, pruneVersions, versionFromImage, pickVersionTag, findVersionTag };

'use strict';

const normalLevel = 100;
const maxLevel = 600;
const storageKey = 'tabLevels';
const autoStorageKey = 'autoTabs';
const corsStorageKey = 'corsTabs';
const updateCacheKey = 'updateStatus';
const updateSuccessTtlMs = 60 * 60 * 1000;
const updateFailureTtlMs = 5 * 60 * 1000;
const updateTimeoutMs = 5000;
const levels = new Map();
const autoTabs = new Set();
const corsTabs = new Set();

let hydrated = false;
let updateCheckPromise = null;

function isValidLevel(value) {
  return Number.isInteger(value) && value >= 0 && value <= maxLevel;
}

function parseVersion(value) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)*$/.test(value)) return null;
  return value.split('.').map(Number);
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return 0;

  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return 0;
}

function updateStatusResult(version, latestVersion) {
  if (!parseVersion(latestVersion)) {
    return { version, status: 'unknown', latestVersion: null };
  }
  return {
    version,
    status: compareVersions(version, latestVersion) < 0 ? 'update-available' : 'up-to-date',
    latestVersion,
  };
}

async function readUpdateCache() {
  try {
    const data = await browser.storage.session.get([updateCacheKey]);
    const cache = data[updateCacheKey];
    if (cache && typeof cache === 'object') return cache;
  } catch {
    // Fall through to a fresh check when the cache is unavailable.
  }
  return null;
}

async function writeUpdateCache(cache) {
  try {
    await browser.storage.session.set({ [updateCacheKey]: cache });
  } catch {
    // The status still resolves even when session storage is unavailable.
  }
}

async function fetchLatestVersion(updateUrl, geckoId) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), updateTimeoutMs);

  try {
    const response = await fetch(updateUrl, { cache: 'no-cache', signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const data = await response.json();
    const updates = data?.addons?.[geckoId]?.updates;
    if (!Array.isArray(updates)) throw new Error('Malformed update manifest');

    let latestVersion = null;
    for (const entry of updates) {
      const version = entry?.version;
      if (!parseVersion(version)) continue;
      if (!latestVersion || compareVersions(version, latestVersion) > 0) latestVersion = version;
    }

    if (!latestVersion) throw new Error('No valid update versions');
    return latestVersion;
  } finally {
    clearTimeout(timeout);
  }
}

async function runUpdateCheck(updateUrl, geckoId) {
  try {
    if (!updateUrl || !geckoId) throw new Error('Missing update metadata');
    const latestVersion = await fetchLatestVersion(updateUrl, geckoId);
    await writeUpdateCache({ checkedAt: Date.now(), latestVersion, failed: false });
    return latestVersion;
  } catch {
    await writeUpdateCache({ checkedAt: Date.now(), latestVersion: null, failed: true });
    return null;
  }
}

async function getUpdateStatus() {
  const manifest = browser.runtime.getManifest();
  const version = manifest.version;
  const gecko = manifest.browser_specific_settings?.gecko ?? {};
  const now = Date.now();
  const cache = await readUpdateCache();

  if (cache && typeof cache.checkedAt === 'number') {
    const ttl = cache.failed ? updateFailureTtlMs : updateSuccessTtlMs;
    if (now - cache.checkedAt < ttl) {
      // Always compare against the live manifest so an upgrade clears an outdated status.
      return updateStatusResult(version, cache.failed ? null : cache.latestVersion);
    }
  }

  updateCheckPromise ??= runUpdateCheck(gecko.update_url, gecko.id).finally(() => {
    updateCheckPromise = null;
  });

  return updateStatusResult(version, await updateCheckPromise);
}

function getOrigin(url) {
  if (!url) return '';
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
}

function setHeader(headers, name, value) {
  const lower = name.toLowerCase();
  let updated = false;
  for (let i = headers.length - 1; i >= 0; i -= 1) {
    if (headers[i].name.toLowerCase() === lower) {
      if (!updated) {
        headers[i].value = value;
        updated = true;
      } else {
        headers.splice(i, 1);
      }
    }
  }
  if (!updated) headers.push({ name, value });
}

function ensureVaryOrigin(headers) {
  const existing = headers.find((header) => header.name.toLowerCase() === 'vary');
  if (!existing) {
    headers.push({ name: 'Vary', value: 'Origin' });
    return;
  }
  const tokens = existing.value.split(',').map((token) => token.trim().toLowerCase());
  if (!tokens.includes('*') && !tokens.includes('origin')) {
    existing.value = `${existing.value}, Origin`;
  }
}

async function saveState() {
  try {
    await browser.storage.session.set({
      [storageKey]: Object.fromEntries(levels),
      [autoStorageKey]: [...autoTabs],
      [corsStorageKey]: [...corsTabs],
    });
  } catch {
    // Keep in-memory state working even if session storage is unavailable.
  }
}

async function updateBadge(tabId, value, auto) {
  try {
    if (!auto && value === normalLevel) {
      await browser.action.setBadgeText({ tabId, text: '' });
      return;
    }
    await browser.action.setBadgeBackgroundColor({ tabId, color: '#2456a3' });
    await browser.action.setBadgeTextColor({ tabId, color: '#ffffff' });
    await browser.action.setBadgeText({ tabId, text: auto ? 'AUTO' : `${value}%` });
  } catch {
    // Ignore tabs that closed before the badge update finished.
  }
}

async function broadcastState(tabId, level, auto) {
  await Promise.all([
    browser.tabs.sendMessage(tabId, { type: 'state-changed', level, auto }).catch(() => {}),
    browser.runtime.sendMessage({ type: 'state-changed', tabId, level, auto }).catch(() => {}),
  ]);
}

const ready = browser.storage.session
  .get([storageKey, autoStorageKey, corsStorageKey])
  .then((data) => {
    const saved = data[storageKey];
    if (saved && typeof saved === 'object') {
      for (const [id, value] of Object.entries(saved)) {
        const tabId = Number(id);
        if (Number.isInteger(tabId) && isValidLevel(value) && value !== normalLevel) {
          levels.set(tabId, value);
          corsTabs.add(tabId);
        }
      }
    }

    const savedAutoTabs = data[autoStorageKey];
    if (Array.isArray(savedAutoTabs)) {
      for (const id of savedAutoTabs) {
        const tabId = Number(id);
        if (Number.isInteger(tabId) && tabId >= 0) {
          autoTabs.add(tabId);
          corsTabs.add(tabId);
        }
      }
    }

    const savedCorsTabs = data[corsStorageKey];
    if (Array.isArray(savedCorsTabs)) {
      for (const id of savedCorsTabs) {
        const tabId = Number(id);
        if (Number.isInteger(tabId) && tabId >= 0) corsTabs.add(tabId);
      }
    }
  })
  .catch(() => {})
  .finally(() => {
    hydrated = true;
  });

function handleHeaders(details) {
  if (details.tabId < 0) return;

  const requestOrigin = getOrigin(details.originUrl || details.documentUrl);
  const mediaOrigin = getOrigin(details.url);
  if (!requestOrigin || !mediaOrigin || requestOrigin === mediaOrigin) return;

  const headers = details.responseHeaders || [];
  // Keep non-CORS and CORS cache entries separate so reloading with crossOrigin hits the network.
  ensureVaryOrigin(headers);

  if (levels.has(details.tabId) || autoTabs.has(details.tabId) || corsTabs.has(details.tabId)) {
    setHeader(headers, 'Access-Control-Allow-Origin', requestOrigin);
    setHeader(headers, 'Access-Control-Allow-Credentials', 'true');
  }

  return { responseHeaders: headers };
}

browser.webRequest.onHeadersReceived.addListener(
  (details) => (hydrated ? handleHeaders(details) : ready.then(() => handleHeaders(details))),
  { urls: ['http://*/*', 'https://*/*'], types: ['media'] },
  ['blocking', 'responseHeaders']
);

browser.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  const removedLevel = levels.delete(tabId);
  const removedAuto = autoTabs.delete(tabId);
  const removedCors = corsTabs.delete(tabId);
  if (removedLevel || removedAuto || removedCors) await saveState();
});

browser.runtime.onMessage.addListener((message, sender) => {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'get-update-status') return getUpdateStatus();

  if (message.type === 'get-level') {
    const tabId = Number.isInteger(message.tabId) ? message.tabId : sender.tab?.id;
    if (!Number.isInteger(tabId)) return Promise.resolve({ level: normalLevel, auto: false });

    return ready.then(async () => {
      const level = levels.get(tabId) ?? normalLevel;
      const auto = autoTabs.has(tabId);
      if (sender.frameId === 0) {
        if (auto || level !== normalLevel) await updateBadge(tabId, level, auto);
        else if (corsTabs.delete(tabId)) await saveState();
      }
      return { level, auto };
    });
  }

  if (message.type === 'set-state') {
    const tabId = message.tabId;
    const value = message.level;
    const auto = message.auto;
    if (!Number.isInteger(tabId) || !isValidLevel(value) || typeof auto !== 'boolean') return;

    return ready.then(async () => {
      const previousLevel = levels.get(tabId) ?? normalLevel;
      const previousAuto = autoTabs.has(tabId);

      if (value === normalLevel) {
        levels.delete(tabId);
      } else {
        levels.set(tabId, value);
        corsTabs.add(tabId);
      }

      if (auto) {
        autoTabs.add(tabId);
        corsTabs.add(tabId);
      } else {
        autoTabs.delete(tabId);
      }

      const changed = previousLevel !== value || previousAuto !== auto;
      await Promise.all([
        saveState(),
        updateBadge(tabId, value, auto),
        changed ? broadcastState(tabId, value, auto) : undefined,
      ]);
      return { level: value, auto };
    });
  }
});

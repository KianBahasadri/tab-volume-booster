'use strict';

const normalLevel = 100;
const meterMinDb = -60;
const peakHoldMs = 850;
const clipHoldMs = 1500;

const inSidebar = browser.extension?.getViews?.({ type: 'sidebar' })?.includes(window) === true;

const slider = document.getElementById('level');
const autoButton = document.getElementById('auto');
const normalizeButton = document.getElementById('normalize');
const valueOutput = document.getElementById('value');
const resetButton = document.getElementById('reset');
const statusElement = document.getElementById('status');
const meterElement = document.getElementById('meter');
const meterFill = document.getElementById('meterFill');
const meterPeak = document.getElementById('meterPeak');
const clipElement = document.getElementById('clip');
const pinButton = document.getElementById('pin');
const repoLink = document.getElementById('repoLink');
const versionStatus = document.getElementById('versionStatus');
const versionLabel = document.getElementById('versionLabel');
const statusIconOk = document.getElementById('statusIconOk');
const statusIconUpdate = document.getElementById('statusIconUpdate');
const statusIconUnknown = document.getElementById('statusIconUnknown');
const manifest = browser.runtime.getManifest();
const extensionVersion = manifest.version;
const homepageUrl = typeof manifest.homepage_url === 'string' ? manifest.homepage_url : '';
const frameStatuses = new Map();
const framePorts = new Map();
const framePeaks = new Map();

let activeTabId;
let activeWindowId;
let currentLevel = normalLevel;
let currentAuto = false;
let currentNormalize = false;
let unavailablePage = false;
let syncId = 0;
let animationFrame = 0;
let meterLevel = 0;
let peakHold = 0;
let peakHoldUntil = 0;
let clipUntil = 0;

if (inSidebar) document.body.classList.add('sidebar');
pinButton.textContent = inSidebar ? 'Unpin' : 'Pin';
pinButton.title = inSidebar ? 'Close the sidebar' : 'Open in the sidebar';
versionLabel.textContent = `v${extensionVersion}`;
if (homepageUrl) repoLink.setAttribute('href', homepageUrl);
renderUpdateStatus('checking');

function dbToPercent(db) {
  const clamped = Math.max(meterMinDb, Math.min(0, db));
  return ((clamped - meterMinDb) / -meterMinDb) * 100;
}

function amplitudeToPercent(amplitude) {
  if (amplitude <= 0) return 0;
  return dbToPercent(20 * Math.log10(amplitude));
}

function renderUpdateStatus(status, latestVersion) {
  const latest = typeof latestVersion === 'string' ? latestVersion : '';
  let message = 'Could not check for updates';
  let activeIcon = statusIconUnknown;
  let href = '';

  if (status === 'checking') {
    message = 'Checking for updates…';
  } else if (status === 'up-to-date') {
    message = latest ? `Up to date (v${latest})` : 'Up to date';
    activeIcon = statusIconOk;
  } else if (status === 'update-available') {
    message = latest ? `Update available: v${latest}` : 'Update available';
    activeIcon = statusIconUpdate;
    if (homepageUrl) href = `${homepageUrl}/releases/latest`;
  }

  for (const icon of [statusIconOk, statusIconUpdate, statusIconUnknown]) {
    icon.hidden = icon !== activeIcon;
    icon.title = icon === activeIcon ? message : '';
  }
  versionStatus.title = message;
  if (href) versionStatus.setAttribute('href', href);
  else versionStatus.removeAttribute('href');
}

async function checkForUpdates() {
  const response = await browser.runtime
    .sendMessage({ type: 'get-update-status' })
    .catch(() => null);
  if (response?.status === 'up-to-date' || response?.status === 'update-available') {
    renderUpdateStatus(response.status, response.latestVersion);
  } else {
    renderUpdateStatus('unknown');
  }
}

function renderMeter(clipActive) {
  const levelPercent = amplitudeToPercent(meterLevel);
  meterFill.style.clipPath = `inset(0 ${100 - levelPercent}% 0 0)`;

  const peakPercent = amplitudeToPercent(peakHold);
  meterPeak.style.left = `${peakPercent}%`;
  meterPeak.hidden = peakHold <= 0;

  const levelDb = meterLevel > 0 ? 20 * Math.log10(meterLevel) : meterMinDb;
  meterElement.setAttribute('aria-valuenow', String(Math.min(0, Math.round(levelDb))));
  clipElement.hidden = !clipActive;
}

function animateMeter(now) {
  animationFrame = 0;

  let peak = 0;
  for (const value of framePeaks.values()) {
    if (value > peak) peak = value;
  }

  if (peak > meterLevel) meterLevel = peak;
  else meterLevel = Math.max(peak, meterLevel * 0.9);
  if (meterLevel < 0.001) meterLevel = 0;

  if (peak >= peakHold) {
    peakHold = peak;
    peakHoldUntil = now + peakHoldMs;
  } else if (now >= peakHoldUntil) {
    peakHold = Math.max(peak, peakHold * 0.9);
  }
  if (peakHold < 0.001) peakHold = 0;

  if (peak >= 1) clipUntil = now + clipHoldMs;
  if (clipUntil && now >= clipUntil) clipUntil = 0;

  renderMeter(clipUntil > 0);

  if (meterLevel > 0 || peakHold > 0 || clipUntil > 0) {
    animationFrame = requestAnimationFrame(animateMeter);
  }
}

function startMeterAnimation() {
  if (!animationFrame) animationFrame = requestAnimationFrame(animateMeter);
}

function aggregatePeak() {
  let peak = 0;
  for (const value of framePeaks.values()) {
    if (value > peak) peak = value;
  }
  return peak;
}

function reflowMeter() {
  const peak = aggregatePeak();
  meterLevel = peak;
  peakHold = peak;
  peakHoldUntil = 0;
  if (peak < 1) clipUntil = 0;
  renderMeter(clipUntil > 0);
  startMeterAnimation();
}

function resetMeter() {
  const ports = [...framePorts.values()];
  framePorts.clear();
  framePeaks.clear();
  frameStatuses.clear();

  for (const port of ports) {
    try {
      port.disconnect();
    } catch {
      // The port may already be disconnected by the tab switch.
    }
  }

  if (animationFrame) {
    cancelAnimationFrame(animationFrame);
    animationFrame = 0;
  }
  meterLevel = 0;
  peakHold = 0;
  peakHoldUntil = 0;
  clipUntil = 0;
  renderMeter(false);
}

function connectMeter(frameId) {
  if (framePorts.has(frameId)) return;

  let port;
  try {
    port = browser.tabs.connect(activeTabId, { frameId, name: 'meter' });
  } catch {
    return;
  }

  framePorts.set(frameId, port);
  port.onMessage.addListener((message) => {
    if (framePorts.get(frameId) !== port) return;
    if (!message || typeof message.peak !== 'number' || !Number.isFinite(message.peak)) return;
    framePeaks.set(frameId, Math.max(0, message.peak));
    startMeterAnimation();
  });
  port.onDisconnect.addListener(() => {
    if (framePorts.get(frameId) !== port) return;
    framePorts.delete(frameId);
    framePeaks.delete(frameId);
    frameStatuses.delete(frameId);
    renderStatus();
    reflowMeter();
  });
}

function render() {
  slider.value = currentLevel;
  slider.disabled = unavailablePage || currentAuto;
  slider.hidden = currentAuto;
  slider.setAttribute(
    'aria-valuetext',
    currentAuto ? `${currentLevel}% (Auto)` : `${currentLevel}%`,
  );
  valueOutput.value = currentAuto ? 'Auto' : `${currentLevel}%`;
  autoButton.setAttribute('aria-pressed', String(currentAuto));
  autoButton.disabled = unavailablePage;
  normalizeButton.setAttribute('aria-pressed', String(currentNormalize));
  normalizeButton.disabled = unavailablePage;
  resetButton.disabled =
    unavailablePage ||
    (!currentAuto && !currentNormalize && currentLevel === normalLevel);
  renderStatus();
}

function renderState(level, auto, normalize) {
  currentLevel = level;
  currentAuto = auto;
  currentNormalize = normalize;
  render();
}

function renderStatus() {
  if (unavailablePage) {
    statusElement.textContent = 'Unavailable on this page.';
    return;
  }

  let playing = 0;
  let compatible = 0;
  let metered = 0;
  let unroutedCors = 0;
  let restrictedAfterRouting = false;
  let suspended = false;

  for (const frame of frameStatuses.values()) {
    playing += frame.playing;
    compatible += frame.compatible;
    metered += frame.metered ?? 0;
    unroutedCors += frame.unroutedCors ?? 0;
    restrictedAfterRouting ||= frame.restrictedAfterRouting;
    suspended ||= frame.suspended;
  }

  const active = currentAuto || currentNormalize || currentLevel !== normalLevel;
  let message = '';
  if (restrictedAfterRouting) {
    message = 'A player switched to restricted audio. Reload the page to restore native playback.';
  } else if (!playing) {
    message = 'Start audio or video to hear the adjustment.';
  } else if (!compatible) {
    message = 'Audio from this player is unavailable to the extension.';
  } else if (active && suspended) {
    message = 'Click the player to enable audio processing.';
  } else if (!active && metered === 0) {
    if (suspended) message = 'Click the player to enable live metering.';
    else if (unroutedCors > 0) message = 'Adjust volume to meter cross-origin audio.';
  }
  statusElement.textContent = message;
}

function sendState(level, auto, normalize) {
  currentLevel = level;
  currentAuto = auto;
  currentNormalize = normalize;
  render();
  if (!Number.isInteger(activeTabId)) return;
  browser.runtime
    .sendMessage({ type: 'set-state', tabId: activeTabId, level, auto, normalize })
    .catch(() => {});
}

function handleStateChanged(message) {
  if (message.tabId !== activeTabId) return;
  if (
    !Number.isInteger(message.level) ||
    typeof message.auto !== 'boolean' ||
    typeof message.normalize !== 'boolean'
  ) {
    return;
  }
  renderState(message.level, message.auto, message.normalize);
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'state-changed') {
    handleStateChanged(message);
    return;
  }

  if (message.type !== 'frame-status') return;
  if (sender.tab?.id !== activeTabId) return;

  const frameId = sender.frameId ?? 0;
  frameStatuses.set(frameId, message);
  if (!unavailablePage) connectMeter(frameId);
  renderStatus();
});

slider.addEventListener('input', () => {
  if (unavailablePage || currentAuto) return;
  sendState(slider.valueAsNumber, currentAuto, currentNormalize);
});
autoButton.addEventListener('click', () => {
  if (unavailablePage) return;
  sendState(currentLevel, !currentAuto, currentNormalize);
});
normalizeButton.addEventListener('click', () => {
  if (unavailablePage) return;
  sendState(currentLevel, currentAuto, !currentNormalize);
});
resetButton.addEventListener('click', () => {
  if (unavailablePage) return;
  sendState(normalLevel, false, false);
});
pinButton.addEventListener('click', () => {
  if (inSidebar) {
    browser.sidebarAction.close();
  } else {
    browser.sidebarAction.open();
    window.close();
  }
});

async function syncTab(tabId, focus = false) {
  const requestId = (syncId += 1);
  activeTabId = tabId;
  resetMeter();

  const response = await browser.runtime
    .sendMessage({ type: 'get-level', tabId })
    .catch(() => null);
  if (requestId !== syncId) return;

  const level = Number.isInteger(response?.level) ? response.level : normalLevel;
  const auto = response?.auto === true;
  const normalize = response?.normalize === true;

  try {
    await browser.tabs.sendMessage(tabId, { type: 'query-status' });
    if (requestId !== syncId) return;
    unavailablePage = false;
    for (const frameId of frameStatuses.keys()) connectMeter(frameId);
    renderState(level, auto, normalize);
    if (focus) {
      if (slider.disabled) autoButton.focus();
      else slider.focus();
    }
  } catch {
    if (requestId !== syncId) return;
    unavailablePage = true;
    renderState(level, auto, normalize);
  }
}

browser.tabs.onActivated.addListener(({ tabId, windowId }) => {
  if (activeWindowId !== undefined && windowId !== undefined && windowId !== activeWindowId) return;
  void syncTab(tabId);
});

browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (tabId !== activeTabId) return;
  if (changeInfo.status !== 'loading' && changeInfo.status !== 'complete') return;
  void syncTab(tabId);
});

async function init() {
  void checkForUpdates();

  const [tab] = await browser.tabs
    .query({ active: true, currentWindow: true })
    .catch(() => []);
  if (!tab || !Number.isInteger(tab.id)) {
    unavailablePage = true;
    renderState(normalLevel, false, false);
    return;
  }

  activeWindowId = tab.windowId;
  await syncTab(tab.id, true);
}

void init();

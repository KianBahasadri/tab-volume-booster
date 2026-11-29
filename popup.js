'use strict';

const normalLevel = 100;
const minDb = -60;
const peakHoldMs = 900;
const clipHoldMs = 1200;
const meterFallPerSecond = 260;
const peakFallPerSecond = 120;

const isSidebar = browser.extension.getViews({ type: 'sidebar' }).includes(window);
const slider = document.getElementById('level');
const valueOutput = document.getElementById('value');
const resetButton = document.getElementById('reset');
const pinButton = document.getElementById('pin');
const statusElement = document.getElementById('status');
const meterElement = document.getElementById('meter');
const meterFill = document.getElementById('meter-fill');
const meterPeak = document.getElementById('meter-peak');
const clipElement = document.getElementById('clip');
const frameStatuses = new Map();
const framePeaks = new Map();
const meterPorts = new Map();
const meterState = {
  peak: 0,
  display: 0,
  hold: 0,
  holdUntil: 0,
  clipUntil: 0,
  raf: 0,
  lastTime: 0,
};

let activeTabId;
let sidebarWindowId;
let attachSequence = 0;
let currentLevel = normalLevel;
let unavailablePage = false;

document.body.classList.toggle('sidebar', isSidebar);
pinButton.textContent = isSidebar ? 'Unpin' : 'Pin';

function dbToPercent(db) {
  if (!(db > minDb)) return 0;
  if (db >= 0) return 100;
  return ((db - minDb) / -minDb) * 100;
}

function peakToPercent(peak) {
  if (!(peak > 0)) return 0;
  return dbToPercent(20 * Math.log10(peak));
}

function renderLevel(value) {
  currentLevel = value;
  slider.value = value;
  slider.setAttribute('aria-valuetext', `${value}%`);
  valueOutput.value = `${value}%`;
  resetButton.disabled = unavailablePage || value === normalLevel;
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
    metered += frame.metered;
    unroutedCors += frame.unroutedCors;
    restrictedAfterRouting ||= frame.restrictedAfterRouting;
    suspended ||= frame.suspended;
  }

  let message = '';
  if (restrictedAfterRouting) {
    message = 'A player switched to restricted audio. Reload the page to restore native playback.';
  } else if (!playing) {
    message = 'Start audio or video to hear the adjustment.';
  } else if (!compatible) {
    message = 'Audio from this player is unavailable to the extension.';
  } else if (currentLevel === normalLevel && metered === 0 && unroutedCors > 0) {
    message = 'Adjust volume to meter cross-origin audio.';
  } else if (currentLevel === normalLevel && metered === 0 && suspended) {
    message = 'Click the player to enable live metering.';
  } else if (currentLevel !== normalLevel && suspended) {
    message = 'Click the player to enable audio processing.';
  }
  statusElement.textContent = message;
}

function renderMeter() {
  const percent = Math.max(0, Math.min(100, meterState.display));
  meterFill.style.clipPath = `inset(0 ${100 - percent}% 0 0)`;

  const hold = Math.max(0, Math.min(100, meterState.hold));
  meterPeak.style.display = hold > 0.5 ? 'block' : 'none';
  meterPeak.style.left = `${hold}%`;

  const db = minDb + (percent / 100) * -minDb;
  meterElement.setAttribute('aria-valuenow', String(Math.round(db)));
}

function ensureMeterAnimation() {
  if (meterState.raf) return;

  const now = performance.now();
  if (meterState.display <= 0 && meterState.hold <= 0 && now >= meterState.clipUntil) return;

  meterState.lastTime = 0;
  meterState.raf = requestAnimationFrame(animateMeter);
}

function animateMeter(timestamp) {
  meterState.raf = 0;
  const last = meterState.lastTime || timestamp;
  const elapsed = Math.min(Math.max(timestamp - last, 0), 100) / 1000;
  meterState.lastTime = timestamp;
  let active = false;

  if (meterState.display > 0) {
    meterState.display = Math.max(0, meterState.display - meterFallPerSecond * elapsed);
    active = meterState.display > 0;
  }

  if (meterState.hold > 0) {
    if (timestamp < meterState.holdUntil) {
      active = true;
    } else {
      meterState.hold = Math.max(
        meterState.display,
        meterState.hold - peakFallPerSecond * elapsed,
      );
      if (meterState.hold > meterState.display + 0.01) {
        active = true;
      } else {
        meterState.hold = meterState.display;
      }
    }
  }

  if (timestamp < meterState.clipUntil) {
    active = true;
  } else {
    meterState.clipUntil = 0;
    clipElement.hidden = true;
  }

  renderMeter();
  if (active) meterState.raf = requestAnimationFrame(animateMeter);
  else meterState.lastTime = 0;
}

function updateMeter() {
  const peak = Math.max(0, ...framePeaks.values());
  meterState.peak = peak;

  const percent = peakToPercent(peak);
  const now = performance.now();
  if (percent > meterState.display) meterState.display = percent;
  if (percent >= meterState.hold) {
    meterState.hold = percent;
    meterState.holdUntil = now + peakHoldMs;
  }
  if (peak >= 1) {
    meterState.clipUntil = now + clipHoldMs;
    clipElement.hidden = false;
  }

  renderMeter();
  ensureMeterAnimation();
}

function resetMeter() {
  framePeaks.clear();
  meterState.peak = 0;
  meterState.display = 0;
  meterState.hold = 0;
  meterState.holdUntil = 0;
  meterState.clipUntil = 0;
  meterState.lastTime = 0;
  if (meterState.raf) {
    cancelAnimationFrame(meterState.raf);
    meterState.raf = 0;
  }
  clipElement.hidden = true;
  renderMeter();
}

function connectMeterFrame(frameId) {
  if (!Number.isInteger(activeTabId) || meterPorts.has(frameId)) return;

  let port;
  try {
    port = browser.tabs.connect(activeTabId, { frameId, name: 'meter' });
  } catch {
    return;
  }

  meterPorts.set(frameId, port);
  port.onMessage.addListener((message) => {
    if (meterPorts.get(frameId) !== port) return;
    const peak = Number(message?.peak);
    if (!Number.isFinite(peak) || peak < 0) return;
    framePeaks.set(frameId, peak);
    updateMeter();
  });
  port.onDisconnect.addListener(() => {
    if (meterPorts.get(frameId) !== port) return;
    meterPorts.delete(frameId);
    framePeaks.delete(frameId);
    frameStatuses.delete(frameId);
    updateMeter();
    renderStatus();
  });
}

function detachFrames() {
  const ports = [...meterPorts.values()];
  meterPorts.clear();
  frameStatuses.clear();
  for (const port of ports) {
    try {
      port.disconnect();
    } catch {
      // Ignore ports that already disconnected.
    }
  }
  resetMeter();
}

function setLevel(value) {
  renderLevel(value);
  renderStatus();
  if (!Number.isInteger(activeTabId)) return;
  browser.runtime.sendMessage({ type: 'set-level', tabId: activeTabId, level: value }).catch(() => {});
}

async function attachTab(tabId) {
  if (!Number.isInteger(tabId)) return;

  const sequence = ++attachSequence;
  detachFrames();
  activeTabId = tabId;
  unavailablePage = false;
  slider.disabled = false;
  renderStatus();

  const response = await browser.runtime
    .sendMessage({ type: 'get-level', tabId })
    .catch(() => null);
  if (sequence !== attachSequence) return;
  renderLevel(response?.level ?? normalLevel);
  renderStatus();

  try {
    await browser.tabs.sendMessage(tabId, { type: 'query-status' });
  } catch {
    if (sequence !== attachSequence) return;
    unavailablePage = true;
    slider.disabled = true;
    renderLevel(currentLevel);
    renderStatus();
    return;
  }
  if (sequence !== attachSequence) return;
  slider.focus();
}

function showUnavailable() {
  unavailablePage = true;
  slider.disabled = true;
  renderLevel(currentLevel);
  renderStatus();
}

function handleTabActivated({ tabId, windowId }) {
  if (windowId !== sidebarWindowId) return;
  return attachTab(tabId);
}

function handleTabUpdated(tabId, changeInfo) {
  if (tabId !== activeTabId) return;
  if (changeInfo.status !== 'loading' && changeInfo.status !== 'complete') return;
  return attachTab(tabId);
}

async function init() {
  const tabs = await browser.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  const tab = tabs[0];
  if (!tab || !Number.isInteger(tab.id)) {
    showUnavailable();
    return;
  }

  if (isSidebar) {
    sidebarWindowId = tab.windowId;
    browser.tabs.onActivated.addListener(handleTabActivated);
    browser.tabs.onUpdated.addListener(handleTabUpdated);
  }

  await attachTab(tab.id);
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'frame-status') {
    if (sender.tab?.id !== activeTabId) return;
    const frameId = sender.frameId ?? 0;
    frameStatuses.set(frameId, message);
    connectMeterFrame(frameId);
    renderStatus();
    return;
  }

  if (message.type === 'level-changed' && message.tabId === activeTabId) {
    renderLevel(message.level);
    renderStatus();
  }
});

slider.addEventListener('input', () => setLevel(slider.valueAsNumber));
resetButton.addEventListener('click', () => setLevel(normalLevel));
pinButton.addEventListener('click', () => {
  if (isSidebar) {
    browser.sidebarAction.close();
    return;
  }
  browser.sidebarAction.open();
  window.close();
});

void init();

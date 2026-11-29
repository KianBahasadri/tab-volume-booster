'use strict';

const normalLevel = 100;
const slider = document.getElementById('level');
const autoButton = document.getElementById('auto');
const valueOutput = document.getElementById('value');
const resetButton = document.getElementById('reset');
const statusElement = document.getElementById('status');
const frameStatuses = new Map();

let activeTabId;
let activeWindowId;
let currentLevel = normalLevel;
let currentAuto = false;
let unavailablePage = false;
let syncId = 0;

function render() {
  slider.value = currentLevel;
  slider.disabled = unavailablePage || currentAuto;
  slider.setAttribute(
    'aria-valuetext',
    currentAuto ? `${currentLevel}% (Auto)` : `${currentLevel}%`,
  );
  valueOutput.value = currentAuto ? 'Auto' : `${currentLevel}%`;
  autoButton.setAttribute('aria-pressed', String(currentAuto));
  autoButton.disabled = unavailablePage;
  resetButton.disabled = unavailablePage || (!currentAuto && currentLevel === normalLevel);
  renderStatus();
}

function renderState(level, auto) {
  currentLevel = level;
  currentAuto = auto;
  render();
}

function renderStatus() {
  if (unavailablePage) {
    statusElement.textContent = 'Unavailable on this page.';
    return;
  }

  let playing = 0;
  let compatible = 0;
  let restrictedAfterRouting = false;
  let suspended = false;

  for (const frame of frameStatuses.values()) {
    playing += frame.playing;
    compatible += frame.compatible;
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
  } else if ((currentAuto || currentLevel !== normalLevel) && suspended) {
    message = 'Click the player to enable audio processing.';
  }
  statusElement.textContent = message;
}

function sendState(level, auto) {
  currentLevel = level;
  currentAuto = auto;
  render();
  if (!Number.isInteger(activeTabId)) return;
  browser.runtime
    .sendMessage({ type: 'set-state', tabId: activeTabId, level, auto })
    .catch(() => {});
}

function handleStateChanged(message) {
  if (message.tabId !== activeTabId) return;
  if (!Number.isInteger(message.level) || typeof message.auto !== 'boolean') return;
  renderState(message.level, message.auto);
}

browser.runtime.onMessage.addListener((message, sender) => {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'state-changed') {
    handleStateChanged(message);
    return;
  }

  if (message.type !== 'frame-status') return;
  if (sender.tab?.id !== activeTabId) return;

  frameStatuses.set(sender.frameId ?? 0, message);
  renderStatus();
});

slider.addEventListener('input', () => {
  if (unavailablePage || currentAuto) return;
  sendState(slider.valueAsNumber, currentAuto);
});
autoButton.addEventListener('click', () => {
  if (unavailablePage) return;
  sendState(currentLevel, !currentAuto);
});
resetButton.addEventListener('click', () => {
  if (unavailablePage) return;
  sendState(normalLevel, false);
});

async function syncTab(tabId, focus = false) {
  const requestId = (syncId += 1);
  activeTabId = tabId;
  frameStatuses.clear();

  const response = await browser.runtime
    .sendMessage({ type: 'get-level', tabId })
    .catch(() => null);
  if (requestId !== syncId) return;

  const level = Number.isInteger(response?.level) ? response.level : normalLevel;
  const auto = response?.auto === true;

  try {
    await browser.tabs.sendMessage(tabId, { type: 'query-status' });
    if (requestId !== syncId) return;
    unavailablePage = false;
    renderState(level, auto);
    if (focus) {
      if (slider.disabled) autoButton.focus();
      else slider.focus();
    }
  } catch {
    if (requestId !== syncId) return;
    unavailablePage = true;
    renderState(level, auto);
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
  const [tab] = await browser.tabs
    .query({ active: true, currentWindow: true })
    .catch(() => []);
  if (!tab || !Number.isInteger(tab.id)) {
    unavailablePage = true;
    renderState(normalLevel, false);
    return;
  }

  activeWindowId = tab.windowId;
  await syncTab(tab.id, true);
}

void init();

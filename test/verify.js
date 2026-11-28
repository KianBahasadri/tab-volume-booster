'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

class FakeTimeRanges {
  constructor(ranges = []) {
    this.ranges = ranges;
  }

  get length() {
    return this.ranges.length;
  }

  start(index) {
    return this.ranges[index][0];
  }

  end(index) {
    return this.ranges[index][1];
  }
}

class FakeEventTarget {
  constructor() {
    this.listeners = [];
  }

  addEventListener(type, listener, options) {
    const capture = options === true || options?.capture === true;
    this.listeners.push({ type, listener, capture, once: options?.once === true });
  }

  removeEventListener(type, listener, options) {
    const capture = options === true || options?.capture === true;
    this.listeners = this.listeners.filter(
      (entry) => !(entry.type === type && entry.listener === listener && entry.capture === capture),
    );
  }

  dispatchEvent(event) {
    event.target ??= this;
    const pathNodes = [];
    for (let node = this; node; node = node.parentNode ?? null) pathNodes.push(node);

    const invoke = (node, capture) => {
      for (const entry of [...node.listeners]) {
        if (entry.type !== event.type || entry.capture !== capture) continue;
        if (entry.once) node.removeEventListener(entry.type, entry.listener, entry.capture);
        entry.listener.call(node, event);
      }
    };

    for (let i = pathNodes.length - 1; i > 0; i -= 1) invoke(pathNodes[i], true);
    invoke(this, true);
    invoke(this, false);
    if (event.bubbles !== false) {
      for (let i = 1; i < pathNodes.length; i += 1) invoke(pathNodes[i], false);
    }
    return true;
  }
}

class FakeMediaElement extends FakeEventTarget {
  constructor(url, options = {}) {
    super();
    this.currentSrc = url;
    this.currentTime = options.time ?? 0;
    this.duration = options.duration ?? 60;
    this.playbackRate = options.rate ?? 1;
    this.paused = options.paused ?? false;
    this.ended = false;
    this.autoplay = options.autoplay ?? false;
    this.readyState = 2;
    this.attributes = new Map();
    this.preload = 'metadata';
    this.seekable = new FakeTimeRanges(options.seekable ?? [[0, this.duration]]);
    this.isConnected = true;
    this.srcObject = null;
    this.mediaKeys = null;
    this.sinkId = '';
    this.mozAudioCaptured = false;
    this.crossOrigin = null;
    this.loadCalls = 0;
    this.playCalls = 0;
    this.pauseCalls = 0;
    this.currentTimeSets = [];

    if (options.preload !== undefined) this.setAttribute('preload', options.preload);
  }

  get preload() {
    return this.attributes.get('preload') ?? 'metadata';
  }

  set preload(value) {
    this.attributes.set('preload', String(value));
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'crossorigin') this.crossOrigin = null;
  }

  load() {
    this.loadCalls += 1;
    this.currentTime = 0;
    this.readyState = 0;
    this.paused = true;
    this.seekable = new FakeTimeRanges();
  }

  play() {
    this.playCalls += 1;
    this.paused = false;
    return Promise.resolve();
  }

  pause() {
    this.pauseCalls += 1;
    this.paused = true;
  }
}

class FakeTimers {
  constructor() {
    this.nextId = 1;
    this.timers = new Map();
  }

  setTimeout(callback) {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, callback);
    return id;
  }

  clearTimeout(id) {
    this.timers.delete(id);
  }

  runAll() {
    while (this.timers.size) {
      const [id, callback] = this.timers.entries().next().value;
      this.timers.delete(id);
      callback();
    }
  }
}

class FakeMutationObserver {
  observe() {}

  disconnect() {}
}

function loadContent() {
  const timers = new FakeTimers();
  const document = Object.assign(new FakeEventTarget(), {
    querySelectorAll: () => [],
  });
  const window = Object.assign(new FakeEventTarget(), {});

  const context = vm.createContext({
    URL,
    HTMLMediaElement: FakeMediaElement,
    MediaStream: class MediaStream {},
    Element: class Element {},
    MutationObserver: FakeMutationObserver,
    document,
    window,
    location: { origin: 'https://site.example' },
    setTimeout: timers.setTimeout.bind(timers),
    clearTimeout: timers.clearTimeout.bind(timers),
    browser: {
      runtime: {
        onMessage: { addListener() {} },
        sendMessage() {
          return Promise.resolve({ level: 100 });
        },
      },
    },
  });
  context.HTMLMediaElement.HAVE_METADATA = 1;
  context.HTMLMediaElement.HAVE_CURRENT_DATA = 2;

  const source = fs
    .readFileSync(path.join(root, 'content.js'), 'utf8')
    .replace(
      /\}\)\(\);\s*$/,
      'globalThis.__content = { enableCors, refreshPlayers, players, reloading, unavailable };\n})();\n',
    );
  vm.runInContext(source, context, { filename: 'content.js' });

  return { content: context.__content, timers };
}

function mediaEvent(player, type) {
  player.dispatchEvent({ type, bubbles: false });
}

const contentTests = [];
function contentTest(name, callback) {
  contentTests.push({ name, callback });
}

contentTest('restores a delayed seekable range after loadeddata', () => {
  const { content, timers } = loadContent();
  const player = new FakeMediaElement('https://cdn.example/video.mp4', {
    time: 30,
    duration: 60,
    rate: 1.5,
    paused: false,
    preload: 'none',
    seekable: [],
  });

  content.enableCors(player);
  assert.equal(player.crossOrigin, 'use-credentials');
  assert.equal(player.preload, 'metadata');
  assert.equal(player.currentTime, 0);
  assert.equal(content.reloading.has(player), true);

  player.readyState = 1;
  player.seekable = new FakeTimeRanges();
  mediaEvent(player, 'loadedmetadata');
  assert.equal(player.currentTime, 0);
  assert.equal(player.playCalls, 0);
  assert.equal(player.playbackRate, 1.5);

  player.readyState = 2;
  player.seekable = new FakeTimeRanges([[0, 60]]);
  mediaEvent(player, 'loadeddata');
  assert.equal(player.currentTime, 30);
  assert.equal(player.playCalls, 1);
  assert.equal(player.playbackRate, 1.5);
  assert.equal(content.reloading.has(player), false);
  assert.equal(player.getAttribute('preload'), 'metadata');

  timers.runAll();
  assert.equal(content.reloading.has(player), false);
  assert.equal(player.getAttribute('preload'), 'none');
});

contentTest('retries once when a site script resets currentTime on canplay', () => {
  const { content, timers } = loadContent();
  const player = new FakeMediaElement('https://cdn.example/video.mp4', {
    time: 45,
    duration: 100,
    paused: false,
    seekable: [],
  });

  content.enableCors(player);
  player.readyState = 1;
  player.seekable = new FakeTimeRanges([[0, 100]]);
  mediaEvent(player, 'loadedmetadata');
  assert.equal(player.currentTime, 45);

  player.currentTime = 0;
  mediaEvent(player, 'canplay');
  assert.equal(player.currentTime, 45);

  player.currentTime = 0;
  mediaEvent(player, 'playing');
  assert.equal(player.currentTime, 0);

  timers.runAll();
  assert.equal(content.reloading.has(player), false);
});

contentTest('pauses a previously paused autoplay player', () => {
  const { content, timers } = loadContent();
  const player = new FakeMediaElement('https://cdn.example/video.mp4', {
    time: 20,
    duration: 60,
    paused: true,
    autoplay: true,
  });

  content.enableCors(player);
  player.readyState = 1;
  player.seekable = new FakeTimeRanges([[0, 60]]);
  mediaEvent(player, 'loadedmetadata');

  assert.equal(player.currentTime, 20);
  assert.equal(player.playCalls, 0);
  assert.ok(player.pauseCalls >= 1);
  assert.equal(player.paused, true);

  timers.runAll();
});

contentTest('rolls back on a capture-phase source error', () => {
  const { content, timers } = loadContent();
  const player = new FakeMediaElement('https://cdn.example/video.mp4', {
    time: 25,
    duration: 60,
    paused: false,
  });
  const source = Object.assign(new FakeEventTarget(), { parentNode: player });

  content.enableCors(player);
  assert.equal(content.unavailable.has(player), false);

  source.dispatchEvent({ type: 'error', bubbles: false });
  assert.equal(content.unavailable.has(player), true);
  assert.equal(player.crossOrigin, null);
  assert.equal(player.loadCalls, 2);
  assert.equal(content.reloading.has(player), true);

  player.readyState = 1;
  player.seekable = new FakeTimeRanges([[0, 60]]);
  mediaEvent(player, 'loadedmetadata');
  assert.equal(player.currentTime, 25);
  assert.equal(player.playCalls, 1);

  source.dispatchEvent({ type: 'error', bubbles: false });
  assert.equal(player.loadCalls, 2);

  timers.runAll();
  assert.equal(content.reloading.has(player), false);
});

contentTest('aborts restoration when the source changes mid-reload', () => {
  const { content, timers } = loadContent();
  const player = new FakeMediaElement('https://cdn.example/video.mp4', {
    time: 30,
    duration: 60,
    paused: false,
  });

  content.enableCors(player);
  player.currentSrc = 'https://cdn.example/other.mp4';
  player.readyState = 1;
  player.seekable = new FakeTimeRanges([[0, 60]]);
  mediaEvent(player, 'loadedmetadata');

  assert.equal(player.currentTime, 0);
  assert.equal(player.playCalls, 0);
  assert.equal(content.reloading.has(player), false);

  player.readyState = 2;
  mediaEvent(player, 'loadeddata');
  assert.equal(player.currentTime, 0);
  timers.runAll();
});

contentTest('clamps a saved position into a narrower seekable range on canplay', () => {
  const { content, timers } = loadContent();
  const player = new FakeMediaElement('https://cdn.example/video.mp4', {
    time: 2,
    duration: 60,
    paused: false,
    seekable: [],
  });

  content.enableCors(player);
  player.readyState = 1;
  mediaEvent(player, 'loadedmetadata');
  assert.equal(player.currentTime, 0);

  player.readyState = 2;
  player.seekable = new FakeTimeRanges([[5, 60]]);
  mediaEvent(player, 'canplay');

  assert.equal(player.currentTime, 5);
  assert.equal(player.playCalls, 1);
  timers.runAll();
});

contentTest('skips seeking on live streams with an unbounded duration', () => {
  const { content, timers } = loadContent();
  const player = new FakeMediaElement('https://cdn.example/live.m3u8', {
    time: 90,
    duration: Infinity,
    paused: false,
  });

  content.enableCors(player);
  player.readyState = 1;
  mediaEvent(player, 'loadedmetadata');

  assert.equal(player.currentTime, 0);
  assert.equal(player.playCalls, 1);
  timers.runAll();
});

function loadBackground(initialStorage = {}) {
  const storage = structuredClone(initialStorage);
  const listeners = {};
  const context = vm.createContext({
    URL,
    console,
    browser: {
      storage: {
        session: {
          async get(keys) {
            const result = {};
            for (const key of keys) {
              if (key in storage) result[key] = structuredClone(storage[key]);
            }
            return result;
          },
          async set(values) {
            Object.assign(storage, structuredClone(values));
          },
        },
      },
      action: {
        async setBadgeText() {},
        async setBadgeBackgroundColor() {},
        async setBadgeTextColor() {},
      },
      tabs: {
        onRemoved: {
          addListener(listener) {
            listeners.tabRemoved = listener;
          },
        },
        async sendMessage() {},
      },
      runtime: {
        onMessage: {
          addListener(listener) {
            listeners.message = listener;
          },
        },
      },
      webRequest: {
        onHeadersReceived: {
          addListener(listener) {
            listeners.headers = listener;
          },
        },
      },
    },
  });

  vm.runInContext(fs.readFileSync(path.join(root, 'background.js'), 'utf8'), context, {
    filename: 'background.js',
  });

  return { storage, listeners };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

async function headerValues(listeners, tabId) {
  const response = await listeners.headers({
    tabId,
    originUrl: 'https://site.example/page',
    url: 'https://cdn.example/video.mp4',
    responseHeaders: [],
  });
  const values = {};
  for (const header of response?.responseHeaders ?? []) values[header.name.toLowerCase()] = header.value;
  return values;
}

async function verifyBackground() {
  const { storage, listeners } = loadBackground();
  await settle();

  let headers = await headerValues(listeners, 5);
  assert.equal(headers['access-control-allow-origin'], undefined);

  await listeners.message({ type: 'set-level', tabId: 5, level: 200 }, {});
  assert.equal(storage.tabLevels['5'], 200);
  assert.deepEqual(storage.corsTabs, [5]);
  headers = await headerValues(listeners, 5);
  assert.equal(headers['access-control-allow-origin'], 'https://site.example');

  await listeners.message({ type: 'set-level', tabId: 5, level: 100 }, {});
  assert.equal(storage.tabLevels['5'], undefined);
  assert.deepEqual(storage.corsTabs, [5]);
  headers = await headerValues(listeners, 5);
  assert.equal(headers['access-control-allow-origin'], 'https://site.example');
  assert.equal(headers['access-control-allow-credentials'], 'true');

  await listeners.message({ type: 'get-level' }, { tab: { id: 5 }, frameId: 1 });
  assert.deepEqual(storage.corsTabs, [5]);
  headers = await headerValues(listeners, 5);
  assert.equal(headers['access-control-allow-origin'], 'https://site.example');

  await listeners.message({ type: 'get-level', tabId: 5 }, { tab: { id: 5 }, frameId: 0 });
  assert.deepEqual(storage.corsTabs, []);
  headers = await headerValues(listeners, 5);
  assert.equal(headers['access-control-allow-origin'], undefined);

  await listeners.message({ type: 'set-level', tabId: 6, level: 300 }, {});
  assert.deepEqual(storage.corsTabs, [6]);
  await listeners.tabRemoved(6);
  assert.equal(storage.tabLevels['6'], undefined);
  assert.deepEqual(storage.corsTabs, []);
  headers = await headerValues(listeners, 6);
  assert.equal(headers['access-control-allow-origin'], undefined);

  const restored = loadBackground({
    tabLevels: { 7: 250 },
    corsTabs: [7],
  });
  await settle();
  headers = await headerValues(restored.listeners, 7);
  assert.equal(headers['access-control-allow-origin'], 'https://site.example');

  const resetRestored = loadBackground({
    tabLevels: {},
    corsTabs: [8],
  });
  await settle();
  headers = await headerValues(resetRestored.listeners, 8);
  assert.equal(headers['access-control-allow-origin'], 'https://site.example');
  await resetRestored.listeners.message({ type: 'get-level' }, { tab: { id: 8 }, frameId: 0 });
  headers = await headerValues(resetRestored.listeners, 8);
  assert.equal(headers['access-control-allow-origin'], undefined);
}

async function main() {
  let failed = 0;
  for (const test of contentTests) {
    try {
      test.callback();
      console.log(`ok - ${test.name}`);
    } catch (error) {
      failed += 1;
      console.error(`not ok - ${test.name}`);
      console.error(error);
    }
  }

  try {
    await verifyBackground();
    console.log('ok - background keeps CORS headers after Reset until fresh navigation');
  } catch (error) {
    failed += 1;
    console.error('not ok - background keeps CORS headers after Reset until fresh navigation');
    console.error(error);
  }

  if (failed) {
    console.error(`${failed} test(s) failed`);
    process.exitCode = 1;
  } else {
    console.log(`${contentTests.length + 1} tests passed`);
  }
}

void main();

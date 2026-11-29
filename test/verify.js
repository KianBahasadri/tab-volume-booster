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
    this.timeouts = new Map();
    this.intervals = new Map();
  }

  setTimeout(callback) {
    const id = this.nextId;
    this.nextId += 1;
    this.timeouts.set(id, callback);
    return id;
  }

  clearTimeout(id) {
    this.timeouts.delete(id);
  }

  setInterval(callback) {
    const id = this.nextId;
    this.nextId += 1;
    this.intervals.set(id, callback);
    return id;
  }

  clearInterval(id) {
    this.intervals.delete(id);
  }

  runAll() {
    while (this.timeouts.size) {
      const [id, callback] = this.timeouts.entries().next().value;
      this.timeouts.delete(id);
      callback();
    }
  }

  tickIntervals(times = 1) {
    for (let i = 0; i < times; i += 1) {
      for (const callback of [...this.intervals.values()]) callback();
    }
  }
}

class FakeMutationObserver {
  observe() {}

  disconnect() {}
}

class FakeAudioNode {
  constructor() {
    this.connections = [];
  }

  connect(node) {
    this.connections.push(node);
    return node;
  }

  disconnect() {}
}

class FakeAnalyser extends FakeAudioNode {
  constructor() {
    super();
    this.fftSize = 1024;
    this.samples = [];
    this.buffers = [];
  }

  getFloatTimeDomainData(buffer) {
    this.buffers.push(buffer);
    buffer.fill(0);
    for (let i = 0; i < Math.min(buffer.length, this.samples.length); i += 1) {
      buffer[i] = this.samples[i];
    }
  }
}

class FakeGainNode extends FakeAudioNode {
  constructor() {
    super();
    this.gain = {
      value: 1,
      cancelScheduledValues() {},
      setTargetAtTime() {},
    };
  }
}

function createAudioContextClass(initialState, resumeState = 'running') {
  return class FakeAudioContext extends FakeEventTarget {
    constructor() {
      super();
      this.state = initialState;
      this.currentTime = 0;
      this.destination = new FakeAudioNode();
      this.gains = [];
      this.analysers = [];
      this.sources = [];
      this.resumeCalls = 0;
    }

    createGain() {
      const gain = new FakeGainNode();
      this.gains.push(gain);
      return gain;
    }

    createAnalyser() {
      const analyser = new FakeAnalyser();
      this.analysers.push(analyser);
      return analyser;
    }

    createMediaElementSource(player) {
      this.sources.push(player);
      return new FakeAudioNode();
    }

    resume() {
      this.resumeCalls += 1;
      this.state = resumeState;
      this.dispatchEvent({ type: 'statechange', bubbles: false });
      return Promise.resolve();
    }
  };
}

function createMeterPort(name = 'meter') {
  return {
    name,
    messages: [],
    postMessage(message) {
      this.messages.push(message);
    },
    onDisconnect: {
      addListener(listener) {
        this.listeners.push(listener);
      },
      listeners: [],
    },
    emitDisconnect() {
      for (const listener of this.onDisconnect.listeners) listener();
    },
  };
}

function loadContent(options = {}) {
  const timers = new FakeTimers();
  const listeners = { message: [], connect: [] };
  const sentMessages = [];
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
    AudioContext: createAudioContextClass(
      options.audioState ?? 'running',
      options.resumeState ?? 'running',
    ),
    document,
    window,
    location: { origin: 'https://site.example' },
    setTimeout: timers.setTimeout.bind(timers),
    clearTimeout: timers.clearTimeout.bind(timers),
    setInterval: timers.setInterval.bind(timers),
    clearInterval: timers.clearInterval.bind(timers),
    browser: {
      runtime: {
        onMessage: {
          addListener(listener) {
            listeners.message.push(listener);
          },
        },
        onConnect: {
          addListener(listener) {
            listeners.connect.push(listener);
          },
        },
        sendMessage(message) {
          sentMessages.push(message);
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
      `globalThis.__content = {
        enableCors,
        refreshPlayers,
        players,
        reloading,
        unavailable,
        routed,
        meterPorts,
        get audioContext() { return audioContext; },
        get analyser() { return analyser; },
      };
      })();
      `,
    );
  vm.runInContext(source, context, { filename: 'content.js' });

  return { content: context.__content, timers, listeners, sentMessages };
}

function mediaEvent(player, type) {
  player.dispatchEvent({ type, bubbles: false });
}

const contentTests = [];
function contentTest(name, callback) {
  contentTests.push({ name, callback });
}

contentTest('restores a delayed seekable range after loadeddata', () => {
  const { content, timers, listeners } = loadContent();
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
  const { content, timers, listeners } = loadContent();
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
  const { content, timers, listeners } = loadContent();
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
  const { content, timers, listeners } = loadContent();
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
  const { content, timers, listeners } = loadContent();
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
  const { content, timers, listeners } = loadContent();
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
  const { content, timers, listeners } = loadContent();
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

contentTest('routes zero-reload players through a post-gain analyser while metering', () => {
  const { content, timers, listeners, sentMessages } = loadContent();
  const player = new FakeMediaElement('https://site.example/video.mp4', {
    time: 12,
    paused: false,
  });
  player.readyState = 2;
  content.players.add(player);

  content.refreshPlayers();
  assert.equal(content.audioContext, undefined);
  assert.equal(content.routed.has(player), false);

  const port = createMeterPort();
  listeners.connect[0](port);

  const audioContext = content.audioContext;
  assert.ok(audioContext);
  assert.equal(audioContext.analysers.length, 1);
  const analyser = audioContext.analysers[0];
  const gain = audioContext.gains[0];
  assert.equal(analyser.fftSize, 2048);
  assert.equal(gain.connections[0], analyser);
  assert.equal(analyser.connections[0], audioContext.destination);
  assert.equal(content.routed.has(player), true);
  assert.equal(player.loadCalls, 0);
  assert.equal(player.currentTime, 12);
  assert.equal(player.crossOrigin, null);
  assert.equal(timers.intervals.size, 1);

  const status = sentMessages.findLast((message) => message.type === 'frame-status');
  assert.equal(status.metered, 1);
  assert.equal(status.unroutedCors, 0);
  assert.equal(status.suspended, false);
});

contentTest('samples one reused analyser buffer and reports peak with one silence message', () => {
  const { content, timers, listeners } = loadContent();
  const player = new FakeMediaElement('https://site.example/video.mp4', { paused: false });
  player.readyState = 2;
  content.players.add(player);

  const port = createMeterPort();
  listeners.connect[0](port);
  const analyser = content.analyser;
  analyser.samples = [0.2, -0.7, 0.4];

  timers.tickIntervals();
  assert.equal(port.messages.length, 1);
  assert.ok(Math.abs(port.messages[0].peak - 0.7) < 1e-6);

  analyser.samples = [];
  timers.tickIntervals();
  assert.equal(port.messages.length, 2);
  assert.equal(port.messages[1].peak, 0);

  timers.tickIntervals();
  assert.equal(port.messages.length, 2);

  analyser.samples = [0, 1.25];
  timers.tickIntervals();
  assert.equal(port.messages.length, 3);
  assert.equal(port.messages[2].peak, 1.25);

  assert.equal(analyser.buffers.length, 4);
  assert.equal(analyser.buffers[0], analyser.buffers[1]);
  assert.equal(analyser.buffers[0], analyser.buffers[3]);
  assert.equal(analyser.buffers[0].length, 2048);
});

contentTest('clears the sampling interval only after the last meter port disconnects', () => {
  const { timers, listeners } = loadContent();
  const first = createMeterPort();
  const second = createMeterPort();
  listeners.connect[0](first);
  listeners.connect[0](second);
  assert.equal(timers.intervals.size, 1);

  first.emitDisconnect();
  assert.equal(timers.intervals.size, 1);

  second.emitDisconnect();
  assert.equal(timers.intervals.size, 0);
});

contentTest('never reloads cross-origin non-CORS media at 100% while metering', () => {
  const { content, listeners, sentMessages } = loadContent();
  const player = new FakeMediaElement('https://cdn.example/video.mp4', { paused: false });
  player.readyState = 2;
  content.players.add(player);

  const port = createMeterPort();
  listeners.connect[0](port);

  assert.equal(content.audioContext, undefined);
  assert.equal(content.routed.has(player), false);
  assert.equal(player.loadCalls, 0);
  assert.equal(player.crossOrigin, null);

  const status = sentMessages.findLast((message) => message.type === 'frame-status');
  assert.equal(status.playing, 1);
  assert.equal(status.compatible, 1);
  assert.equal(status.metered, 0);
  assert.equal(status.unroutedCors, 1);
  assert.equal(status.suspended, false);
});

contentTest('resumes a suspended audio context when metering is active', () => {
  const { content, timers, listeners } = loadContent({ audioState: 'suspended' });
  const player = new FakeMediaElement('https://site.example/video.mp4', { paused: false });
  player.readyState = 2;
  content.players.add(player);

  listeners.connect[0](createMeterPort());

  assert.equal(content.audioContext.state, 'running');
  assert.equal(content.audioContext.resumeCalls, 1);
  assert.equal(content.routed.has(player), true);
  assert.equal(timers.intervals.size, 1);
});

contentTest('does not route at 100% until the metered audio context is running', () => {
  const { content, listeners, sentMessages } = loadContent({
    audioState: 'suspended',
    resumeState: 'suspended',
  });
  const player = new FakeMediaElement('https://site.example/video.mp4', { paused: false });
  player.readyState = 2;
  content.players.add(player);

  listeners.connect[0](createMeterPort());

  assert.equal(content.audioContext.state, 'suspended');
  assert.equal(content.audioContext.resumeCalls, 1);
  assert.equal(content.audioContext.sources.length, 0);
  assert.equal(content.routed.has(player), false);

  const status = sentMessages.findLast((message) => message.type === 'frame-status');
  assert.equal(status.playing, 1);
  assert.equal(status.metered, 0);
  assert.equal(status.suspended, true);
});

function loadBackground(initialStorage = {}) {
  const storage = structuredClone(initialStorage);
  const listeners = {};
  const broadcastMessages = [];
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
        async sendMessage(message) {
          broadcastMessages.push(structuredClone(message));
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

  return { storage, listeners, broadcastMessages };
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
  const { storage, listeners, broadcastMessages } = loadBackground();
  await settle();

  let headers = await headerValues(listeners, 5);
  assert.equal(headers['access-control-allow-origin'], undefined);

  await listeners.message({ type: 'set-level', tabId: 5, level: 200 }, {});
  assert.equal(storage.tabLevels['5'], 200);
  assert.deepEqual(storage.corsTabs, [5]);
  assert.deepEqual(broadcastMessages.at(-1), { type: 'level-changed', tabId: 5, level: 200 });
  headers = await headerValues(listeners, 5);
  assert.equal(headers['access-control-allow-origin'], 'https://site.example');

  await listeners.message({ type: 'set-level', tabId: 5, level: 100 }, {});
  assert.equal(storage.tabLevels['5'], undefined);
  assert.deepEqual(storage.corsTabs, [5]);
  assert.deepEqual(broadcastMessages.at(-1), { type: 'level-changed', tabId: 5, level: 100 });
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

function createFakeElement(id) {
  const element = new FakeEventTarget();
  const classes = new Set();

  element.id = id;
  element.style = {};
  element.attributes = new Map();
  element.textContent = '';
  element.disabled = false;
  element.hidden = false;
  element.value = '';
  element.focused = false;
  element.classList = {
    toggle(name, force) {
      const add = force === undefined ? !classes.has(name) : Boolean(force);
      if (add) classes.add(name);
      else classes.delete(name);
    },
    contains(name) {
      return classes.has(name);
    },
  };
  element.setAttribute = (name, value) => {
    element.attributes.set(name, String(value));
  };
  element.getAttribute = (name) => (
    element.attributes.has(name) ? element.attributes.get(name) : null
  );
  element.focus = () => {
    element.focused = true;
  };
  Object.defineProperty(element, 'valueAsNumber', {
    get() {
      return Number(element.value);
    },
  });

  return element;
}

function createPopupPort(name) {
  return {
    name,
    messages: [],
    disconnected: false,
    disconnectCalled: false,
    onMessage: {
      listeners: [],
      addListener(listener) {
        this.listeners.push(listener);
      },
    },
    onDisconnect: {
      listeners: [],
      addListener(listener) {
        this.listeners.push(listener);
      },
    },
    emitMessage(message) {
      for (const listener of this.onMessage.listeners) listener(message);
    },
    emitDisconnect() {
      if (this.disconnected) return;
      this.disconnected = true;
      for (const listener of this.onDisconnect.listeners) listener();
    },
    disconnect() {
      this.disconnectCalled = true;
      this.emitDisconnect();
    },
  };
}

function loadPopup(options = {}) {
  const elements = new Map();
  for (const id of [
    'level',
    'value',
    'reset',
    'pin',
    'status',
    'meter',
    'meter-fill',
    'meter-peak',
    'clip',
  ]) {
    elements.set(id, createFakeElement(id));
  }

  const body = createFakeElement('body');
  const document = {
    body,
    getElementById(id) {
      return elements.get(id);
    },
  };
  const calls = [];
  const runtimeListeners = [];
  const tabActivatedListeners = [];
  const tabUpdatedListeners = [];
  const sendMessageCalls = [];
  const connectCalls = [];
  const ports = new Map();
  const animationFrames = new Map();
  const levels = options.levels ?? { 1: 100 };
  let nextAnimationFrame = 1;
  let now = 0;

  const window = Object.assign(new FakeEventTarget(), {
    close() {
      calls.push('window.close');
    },
  });

  const context = vm.createContext({
    URL,
    console,
    window,
    document,
    performance: {
      now() {
        return now;
      },
    },
    requestAnimationFrame(callback) {
      const id = nextAnimationFrame;
      nextAnimationFrame += 1;
      animationFrames.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id) {
      animationFrames.delete(id);
    },
    browser: {
      extension: {
        getViews() {
          return options.sidebar ? [window] : [];
        },
      },
      sidebarAction: {
        async open() {
          calls.push('sidebar.open');
        },
        async close() {
          calls.push('sidebar.close');
        },
      },
      runtime: {
        onMessage: {
          addListener(listener) {
            runtimeListeners.push(listener);
          },
        },
        sendMessage(message) {
          if (message.type === 'get-level' && options.onGetLevel) {
            return Promise.resolve(options.onGetLevel(message));
          }
          if (message.type === 'get-level') {
            return Promise.resolve({ level: levels[message.tabId] ?? 100 });
          }
          return Promise.resolve({ level: message.level });
        },
      },
      tabs: {
        async query() {
          return options.activeTabs ?? [{ id: 1, windowId: 1 }];
        },
        connect(tabId, connectOptions) {
          connectCalls.push({ tabId, ...connectOptions });
          const port = createPopupPort(connectOptions.name);
          ports.set(connectOptions.frameId, port);
          return port;
        },
        async sendMessage(tabId, message) {
          sendMessageCalls.push({ tabId, message });
          if (message.type === 'query-status' && options.onQueryStatus) {
            return options.onQueryStatus(tabId, message);
          }
          return { ok: true };
        },
        onActivated: {
          addListener(listener) {
            tabActivatedListeners.push(listener);
          },
        },
        onUpdated: {
          addListener(listener) {
            tabUpdatedListeners.push(listener);
          },
        },
      },
    },
  });

  const source = fs
    .readFileSync(path.join(root, 'popup.js'), 'utf8')
    .replace(
      /void init\(\);\s*$/,
      `globalThis.__popup = {
        init,
        attachTab,
        handleTabActivated,
        handleTabUpdated,
        renderStatus,
        renderLevel,
        connectMeterFrame,
        detachFrames,
        updateMeter,
        resetMeter,
        dbToPercent,
        peakToPercent,
        frameStatuses,
        framePeaks,
        meterPorts,
        meterState,
        get activeTabId() { return activeTabId; },
        get sidebarWindowId() { return sidebarWindowId; },
        get attachSequence() { return attachSequence; },
        get currentLevel() { return currentLevel; },
        get unavailablePage() { return unavailablePage; },
        get isSidebar() { return isSidebar; },
      };
      `,
    );
  vm.runInContext(source, context, { filename: 'popup.js' });

  return {
    popup: context.__popup,
    elements,
    calls,
    runtimeListeners,
    tabActivatedListeners,
    tabUpdatedListeners,
    sendMessageCalls,
    connectCalls,
    ports,
    runAnimationFrame(timestamp) {
      const callbacks = [...animationFrames.values()];
      animationFrames.clear();
      for (const callback of callbacks) callback(timestamp);
    },
    pendingFrames() {
      return animationFrames.size;
    },
    setNow(value) {
      now = value;
    },
  };
}

function frameStatus(overrides = {}) {
  return {
    type: 'frame-status',
    playing: 1,
    compatible: 1,
    metered: 1,
    unroutedCors: 0,
    restrictedAfterRouting: false,
    suspended: false,
    ...overrides,
  };
}

const popupTests = [];
function popupTest(name, callback) {
  popupTests.push({ name, callback });
}

popupTest('maps -60..0 dBFS onto the fixed meter scale', () => {
  const { popup } = loadPopup();

  assert.equal(popup.dbToPercent(-60), 0);
  assert.equal(popup.dbToPercent(-12), 80);
  assert.equal(popup.dbToPercent(-3), 95);
  assert.equal(popup.dbToPercent(0), 100);
  assert.equal(popup.dbToPercent(6), 100);
  assert.equal(popup.dbToPercent(-Infinity), 0);
  assert.equal(popup.peakToPercent(0), 0);
  assert.ok(Math.abs(popup.peakToPercent(1) - 100) < 1e-9);
  assert.ok(Math.abs(popup.peakToPercent(10 ** (-12 / 20)) - 80) < 1e-9);
  assert.ok(Math.abs(popup.peakToPercent(10 ** (-3 / 20)) - 95) < 1e-9);
});

popupTest('aggregates frame peaks, clips on any frame, and cleans up disconnects', async () => {
  const env = loadPopup();
  await env.popup.attachTab(1);

  const listener = env.runtimeListeners[0];
  listener(frameStatus(), { tab: { id: 1 }, frameId: 0 });
  listener(frameStatus(), { tab: { id: 1 }, frameId: 1 });
  assert.equal(env.connectCalls.length, 2);
  assert.deepEqual(env.connectCalls[0], { tabId: 1, frameId: 0, name: 'meter' });

  env.ports.get(0).emitMessage({ peak: 0.5 });
  env.ports.get(1).emitMessage({ peak: 0.9 });
  assert.equal(env.popup.meterState.peak, 0.9);
  assert.ok(env.popup.meterState.display > 95);
  assert.equal(env.elements.get('clip').hidden, true);

  env.ports.get(0).emitMessage({ peak: 1.2 });
  assert.equal(env.popup.meterState.peak, 1.2);
  assert.equal(env.elements.get('clip').hidden, false);

  env.ports.get(1).emitDisconnect();
  assert.equal(env.popup.framePeaks.has(1), false);
  assert.equal(env.popup.frameStatuses.has(1), false);
  assert.equal(env.popup.meterState.peak, 1.2);

  env.ports.get(0).emitDisconnect();
  assert.equal(env.popup.framePeaks.size, 0);
  assert.equal(env.popup.frameStatuses.size, 0);
  assert.equal(env.popup.meterState.peak, 0);
});

popupTest('stops the meter animation loop once level, peak, and clip are idle', async () => {
  const env = loadPopup();
  await env.popup.attachTab(1);
  env.runtimeListeners[0](frameStatus(), { tab: { id: 1 }, frameId: 0 });
  env.ports.get(0).emitMessage({ peak: 0.5 });
  assert.equal(env.pendingFrames(), 1);

  for (let timestamp = 0; timestamp <= 2000; timestamp += 100) {
    env.runAnimationFrame(timestamp);
  }

  assert.equal(env.popup.meterState.display, 0);
  assert.equal(env.popup.meterState.hold, 0);
  assert.equal(env.pendingFrames(), 0);
  assert.equal(env.elements.get('meter-peak').style.display, 'none');
});

popupTest('opens the sidebar before closing the toolbar popup', async () => {
  const env = loadPopup({ sidebar: false });
  await env.popup.init();

  const pin = env.elements.get('pin');
  assert.equal(pin.textContent, 'Pin');
  pin.dispatchEvent({ type: 'click', bubbles: false });
  assert.deepEqual(env.calls, ['sidebar.open', 'window.close']);
});

popupTest('closes the sidebar from its Unpin button without closing the window', async () => {
  const env = loadPopup({ sidebar: true });
  await env.popup.init();

  const pin = env.elements.get('pin');
  assert.equal(pin.textContent, 'Unpin');
  pin.dispatchEvent({ type: 'click', bubbles: false });
  assert.deepEqual(env.calls, ['sidebar.close']);
});

popupTest('ignores tab switches from other windows and resets on the sidebar tab switch', async () => {
  const env = loadPopup({ sidebar: true, levels: { 1: 100, 3: 300 } });
  await env.popup.init();
  assert.equal(env.popup.sidebarWindowId, 1);

  env.runtimeListeners[0](frameStatus(), { tab: { id: 1 }, frameId: 0 });
  env.ports.get(0).emitMessage({ peak: 1.2 });
  assert.equal(env.elements.get('clip').hidden, false);

  await env.popup.handleTabActivated({ tabId: 2, windowId: 2 });
  assert.equal(env.popup.activeTabId, 1);

  await env.popup.handleTabActivated({ tabId: 3, windowId: 1 });
  assert.equal(env.popup.activeTabId, 3);
  assert.equal(env.popup.currentLevel, 300);
  assert.equal(env.popup.meterState.peak, 0);
  assert.equal(env.popup.framePeaks.size, 0);
  assert.equal(env.popup.frameStatuses.size, 0);
  assert.equal(env.elements.get('clip').hidden, true);
});

popupTest('does not let a stale get-level response overwrite a rapid tab switch', async () => {
  const pending = new Map();
  const env = loadPopup({
    onGetLevel(message) {
      return new Promise((resolve) => {
        pending.set(message.tabId, resolve);
      });
    },
  });

  const first = env.popup.attachTab(4);
  const second = env.popup.attachTab(5);
  await settle();

  pending.get(5)({ level: 500 });
  await settle();
  assert.equal(env.popup.activeTabId, 5);
  assert.equal(env.elements.get('level').value, 500);

  pending.get(4)({ level: 200 });
  await Promise.all([first, second]);

  assert.equal(env.popup.activeTabId, 5);
  assert.equal(env.popup.currentLevel, 500);
  assert.equal(env.elements.get('level').value, 500);
});

popupTest('shows 100% cross-origin and suspended metering hints', async () => {
  const env = loadPopup();
  await env.popup.init();
  const listener = env.runtimeListeners[0];

  listener(frameStatus({ metered: 0, unroutedCors: 1 }), {
    tab: { id: 1 },
    frameId: 0,
  });
  assert.equal(
    env.elements.get('status').textContent,
    'Adjust volume to meter cross-origin audio.',
  );

  listener(frameStatus({ metered: 0, unroutedCors: 1, suspended: true }), {
    tab: { id: 1 },
    frameId: 0,
  });
  assert.equal(
    env.elements.get('status').textContent,
    'Adjust volume to meter cross-origin audio.',
  );

  listener(frameStatus({ metered: 0, suspended: true }), {
    tab: { id: 1 },
    frameId: 0,
  });
  assert.equal(
    env.elements.get('status').textContent,
    'Click the player to enable live metering.',
  );
});

popupTest('reattaches after a restricted sidebar tab becomes available', async () => {
  let restricted = true;
  const env = loadPopup({
    sidebar: true,
    onQueryStatus() {
      return restricted ? Promise.reject(new Error('restricted')) : Promise.resolve({ ok: true });
    },
  });

  await env.popup.init();
  assert.equal(env.popup.unavailablePage, true);
  assert.equal(env.elements.get('level').disabled, true);
  assert.equal(env.elements.get('status').textContent, 'Unavailable on this page.');

  restricted = false;
  await env.popup.handleTabUpdated(1, { status: 'complete' });
  assert.equal(env.popup.unavailablePage, false);
  assert.equal(env.elements.get('level').disabled, false);
});

function verifyManifest() {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));

  assert.equal(manifest.sidebar_action.default_panel, 'popup.html');
  assert.equal(manifest.sidebar_action.default_title, 'Tab Volume Booster');
  assert.equal(manifest.sidebar_action.open_at_install, false);
  assert.deepEqual(manifest.sidebar_action.default_icon, {
    16: 'icon.svg',
    32: 'icon.svg',
  });
  assert.equal(manifest.permissions.includes('tabs'), false);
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

  for (const test of popupTests) {
    try {
      await test.callback();
      console.log(`ok - ${test.name}`);
    } catch (error) {
      failed += 1;
      console.error(`not ok - ${test.name}`);
      console.error(error);
    }
  }

  try {
    verifyManifest();
    console.log('ok - manifest shares popup.html with the sidebar and adds no tabs permission');
  } catch (error) {
    failed += 1;
    console.error('not ok - manifest shares popup.html with the sidebar and adds no tabs permission');
    console.error(error);
  }

  try {
    await verifyBackground();
    console.log('ok - background broadcasts level-changed and keeps CORS headers after Reset');
  } catch (error) {
    failed += 1;
    console.error('not ok - background broadcasts level-changed and keeps CORS headers after Reset');
    console.error(error);
  }

  if (failed) {
    console.error(`${failed} test(s) failed`);
    process.exitCode = 1;
  } else {
    console.log(`${contentTests.length + popupTests.length + 2} tests passed`);
  }
}

void main();

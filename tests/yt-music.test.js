/**
 * YouTube (`youtube.com`) vs YouTube Music (`music.youtube.com`).
 *
 * Blocking `youtube.com` must still catch YouTube and its mirror subdomains
 * (`www.youtube.com`, `m.youtube.com`, etc.), while leaving YouTube Music
 * (`music.youtube.com`) unblocked — across the matcher, policy engine, service
 * worker, popup, and content-script chip.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const Util = require(path.join(ROOT, 'extension/shared/util.js'));
const Config = require(path.join(ROOT, 'extension/shared/config.js'));
const Engine = require(path.join(ROOT, 'extension/shared/engine.js'));

const T0 = new Date(2026, 10, 6, 9, 0, 0).getTime();

test('youtube.com matches YouTube hosts while carving out music.youtube.com', () => {
  const cfg = Config.defaultSettings();

  for (const host of [
    'youtube.com',
    'www.youtube.com',
    'm.youtube.com',
    'gaming.youtube.com',
    'notmusic.youtube.com',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://m.youtube.com/shorts/abc123',
  ]) {
    const found = Engine.findSite(cfg, host);
    assert.ok(found && found.pattern === 'youtube.com', `${host} should match youtube.com`);
  }

  for (const host of [
    'music.youtube.com',
    'www.music.youtube.com',
    'm.music.youtube.com',
    'https://music.youtube.com/',
    'https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RDAMVM',
    'https://music.youtube.com/playlist?list=PL123',
  ]) {
    assert.equal(Engine.findSite(cfg, host), null, `${host} must not be blocked by youtube.com`);
    const parent = Util.isExcludedFromTracked(cfg.sites, host);
    assert.ok(parent && parent.pattern === 'youtube.com', `${host} is recognized as carved out from youtube.com`);
  }
});

test('labels distinguish YouTube and YouTube Music and upgrade legacy Youtube label', () => {
  assert.equal(Util.siteLabel('youtube.com'), 'YouTube');
  assert.equal(Util.siteLabel('music.youtube.com'), 'YouTube Music');
  assert.equal(Util.knownSiteLabel('music.youtube.com'), 'YouTube Music');

  const migrated = Config.normalizeSettings({
    sites: [{ pattern: 'youtube.com', label: 'Youtube', enabled: true }],
  });
  assert.equal(migrated.sites[0].label, 'YouTube');
});

test('YT Music stays open during YT interventions, single-tab locks, cooldowns, blur, and focus hours', () => {
  const cfg = Config.defaultSettings();
  const state = Engine.emptyState(T0);

  // 1. Intervention hits YT, skips YT Music.
  const ytGate = Engine.evaluateNavigation(state, cfg, 'https://www.youtube.com/watch?v=1', 10, T0);
  assert.equal(ytGate.action, 'intervene');
  const musicOpen = Engine.evaluateNavigation(state, cfg, 'https://music.youtube.com/watch?v=1', 11, T0);
  assert.equal(musicOpen.action, 'allow');
  assert.equal(musicOpen.reason, Engine.REASONS.UNTRACKED);

  // 2. Active YT visit blocks a second YT tab, never blocks a YT Music tab.
  const ytStarted = Engine.evaluateNavigation(state, cfg, 'www.youtube.com', 10, T0, { skipIntervention: true });
  assert.equal(ytStarted.action, 'allow');
  assert.equal(ytStarted.reason, 'started');

  const secondYt = Engine.evaluateNavigation(state, cfg, 'm.youtube.com', 12, T0 + 2000);
  assert.equal(secondYt.action, 'block');
  assert.equal(secondYt.reason, Engine.REASONS.SECOND_TAB);

  const musicAlongside = Engine.evaluateNavigation(state, cfg, 'music.youtube.com', 11, T0 + 2000);
  assert.equal(musicAlongside.action, 'allow');
  assert.equal(musicAlongside.reason, Engine.REASONS.UNTRACKED);

  // 3. Blurring YT after grace locks YT on cooldown; YT Music keeps running even unfocused.
  const afterGrace = T0 + 30000;
  const leaveYt = Engine.recordLeave(state, cfg, 'youtube.com', afterGrace, Engine.REASONS.BLUR);
  assert.equal(leaveYt.action, 'close');

  const ytCooling = Engine.evaluateNavigation(state, cfg, 'youtube.com', 10, afterGrace + 1000);
  assert.equal(ytCooling.action, 'block');
  assert.equal(ytCooling.reason, Engine.REASONS.COOLDOWN);

  const musicDuringCooldown = Engine.evaluateNavigation(state, cfg, 'music.youtube.com', 11, afterGrace + 1000);
  assert.equal(musicDuringCooldown.action, 'allow');
  assert.equal(musicDuringCooldown.reason, Engine.REASONS.UNTRACKED);

  const musicUnfocusedBeat = Engine.heartbeat(state, cfg, 'music.youtube.com', 11, afterGrace + 2000, false);
  assert.equal(musicUnfocusedBeat.action, 'allow');
  assert.equal(musicUnfocusedBeat.reason, Engine.REASONS.UNTRACKED);

  // 4. Hard scheduled focus hours block YT, allow YT Music.
  const schedCfg = Config.normalizeSettings(
    Object.assign({}, cfg, {
      schedule: {
        enabled: true,
        pausable: false,
        blocks: [{ id: 'b1', label: 'Focus', days: [0, 1, 2, 3, 4, 5, 6], start: '00:00', end: '23:59', enabled: true }],
      },
    })
  );
  assert.equal(Engine.evaluateNavigation(state, schedCfg, 'youtube.com', 20, afterGrace + 3000).action, 'block');
  assert.equal(Engine.evaluateNavigation(state, schedCfg, 'music.youtube.com', 21, afterGrace + 3000).action, 'allow');
});

test('explicitly adding music.youtube.com still works independently from youtube.com', () => {
  const base = Config.defaultSettings();
  const cfg = Config.normalizeSettings(
    Object.assign({}, base, {
      sites: base.sites.concat(Config.makeSite('music.youtube.com')),
    })
  );
  assert.equal(Engine.findSite(cfg, 'www.youtube.com').pattern, 'youtube.com');
  assert.equal(Engine.findSite(cfg, 'music.youtube.com').pattern, 'music.youtube.com');
});

test('popup and content script use the shared matcher and label untracked YT Music clearly', () => {
  const popupSrc = fs.readFileSync(path.join(ROOT, 'extension/popup/popup.js'), 'utf8');
  assert.match(popupSrc, /Util\.matchSite\(status\.sites,\s*currentTab\.host\)/);
  assert.doesNotMatch(popupSrc, /currentTab\.host\.endsWith\('\.' \+ s\.pattern\)/);

  const contentSrc = fs.readFileSync(path.join(ROOT, 'extension/content.js'), 'utf8');
  assert.match(contentSrc, /untracked = msg\.reason === 'untracked'/);
  assert.match(contentSrc, /Not blocked/);
});

test('service worker leaves music.youtube.com open while redirecting youtube.com', async () => {
  const listeners = { onBeforeNavigate: [], onConnect: [] };
  const evt = (arr) => ({ addListener: (fn) => arr.push(fn) });
  const redirects = [];
  const closed = [];
  const tabs = new Map([
    [1, { id: 1, windowId: 1, url: 'https://music.youtube.com/watch?v=song', status: 'complete', active: true }],
    [2, { id: 2, windowId: 1, url: 'https://www.youtube.com/watch?v=vid', status: 'complete', active: false }],
  ]);

  const chrome = {
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      sync: { get: async () => ({}), set: async () => {} },
    },
    tabs: {
      query: async () => [...tabs.values()],
      get: async (id) => tabs.get(id),
      update: async (id, props) => {
        if (props.url) redirects.push({ tabId: id, url: props.url });
        return tabs.get(id);
      },
      remove: async (id) => closed.push(id),
      onUpdated: { addListener() {} },
      onActivated: { addListener() {} },
      onRemoved: { addListener() {} },
      onReplaced: { addListener() {} },
    },
    windows: { WINDOW_ID_NONE: -1, onFocusChanged: { addListener() {} }, remove: async () => {} },
    webNavigation: {
      onBeforeNavigate: evt(listeners.onBeforeNavigate),
      onHistoryStateUpdated: { addListener() {} },
    },
    alarms: { create: async () => {}, get: async () => undefined, onAlarm: { addListener() {} } },
    notifications: { create: async () => 'n' },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setTitle: async () => {} },
    runtime: {
      getURL: (p) => `chrome-extension://ff/${p}`,
      onMessage: { addListener() {} },
      onConnect: evt(listeners.onConnect),
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      openOptionsPage: () => {},
    },
  };

  const scope = {
    chrome,
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    URL,
    URLSearchParams,
    JSON,
    Promise,
    Date,
    Math,
    Number,
    String,
    Object,
    Array,
    Error,
    Map,
    Set,
    RegExp,
    Boolean,
    Function,
    parseFloat,
    parseInt,
    isNaN,
    encodeURIComponent,
    decodeURIComponent,
    FFUtil: Util,
    FFConfig: Config,
    FFEngine: Engine,
  };
  scope.self = scope;
  scope.globalThis = scope;
  scope.importScripts = () => {};

  vm.createContext(scope);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8'), scope);
  await new Promise((r) => setTimeout(r, 50));

  // Navigating to YT Music causes zero redirects; navigating to YT redirects to the intervention gate.
  listeners.onBeforeNavigate[0]({ tabId: 1, frameId: 0, url: 'https://music.youtube.com/watch?v=song' });
  listeners.onBeforeNavigate[0]({ tabId: 2, frameId: 0, url: 'https://www.youtube.com/watch?v=vid' });
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(redirects.some((r) => r.tabId === 1), false, 'YT Music tab is never redirected');
  assert.equal(redirects.some((r) => r.tabId === 2), true, 'YT tab is redirected to gate');
  assert.equal(closed.length, 0);

  // Content script port on YT Music gets untracked verdict with YouTube Music hostLabel.
  const sent = [];
  const portMsgs = [];
  const port = {
    name: 'focusfrost',
    sender: { tab: { id: 1, windowId: 1 } },
    onMessage: { addListener: (fn) => portMsgs.push(fn) },
    onDisconnect: { addListener() {} },
    postMessage: (msg) => sent.push(msg),
  };
  listeners.onConnect[0](port);
  portMsgs[0]({ type: 'hello', host: 'music.youtube.com', href: 'https://music.youtube.com/' });
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'verdict');
  assert.equal(sent[0].action, 'allow');
  assert.equal(sent[0].reason, 'untracked');
  assert.equal(sent[0].hostLabel, 'YouTube Music');
});

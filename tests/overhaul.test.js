/**
 * FocusFrost — overhaul regression suite.
 *
 * Pins every bug fixed in the extension overhaul:
 *   1. Clicking "End" on the on-page chip closes the tracked tab.
 *   2. Resetting stats clears all counters (no NaN) and wipes the activity log.
 *   3. Mid-visit re-intervention passes a real target URL (never [object Promise])
 *      and walking away from it ends the session and starts the cooldown.
 *   4. Opening the toolbar popup does not blur-close the active tracked tab.
 *   5. Intervention passes survive an MV3 service worker restart via storage.session.
 *   6. Blocked redirects carry the original target URL for breathing / pause return.
 *   7. Static & UI invariants: Focus Hours day-click handler, dynamic version,
 *      FFHold on intervention & Advanced settings, schedule handling on blocked page,
 *      mid-hold label protection, and dark-mode contrast in dashboard simulator.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const EXT = path.join(ROOT, 'extension');

function evt() {
  const listeners = [];
  return {
    addListener: (fn) => listeners.push(fn),
    removeListener: (fn) => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    fire: (...args) => listeners.map((fn) => fn(...args)),
  };
}

function flush() {
  return new Promise((r) => setTimeout(r, 60));
}

async function bootWorker(seed, sessionSeed) {
  for (const key of Object.keys(require.cache)) {
    if (key.includes(`${path.sep}extension${path.sep}`)) delete require.cache[key];
  }
  const Util = require(path.join(EXT, 'shared/util.js'));
  const Config = require(path.join(EXT, 'shared/config.js'));
  const Engine = require(path.join(EXT, 'shared/engine.js'));

  const tabs = new Map();
  let nextTab = 1;
  const store = {
    local: JSON.parse(JSON.stringify(seed || {})),
    sync: {},
    session: JSON.parse(JSON.stringify(sessionSeed || {})),
  };
  const closed = [];
  const redirects = [];

  const e = {
    onBeforeNavigate: evt(),
    onHistoryStateUpdated: evt(),
    onUpdated: evt(),
    onActivated: evt(),
    onFocusChanged: evt(),
    onRemoved: evt(),
    onReplaced: evt(),
    onAlarm: evt(),
    onMessage: evt(),
    onConnect: evt(),
    onInstalled: evt(),
    onStartup: evt(),
  };

  function addTab(url, windowId = 1) {
    const tab = { id: nextTab++, windowId, url, status: 'complete', active: true };
    tabs.set(tab.id, tab);
    return tab;
  }

  function makeStorage(area) {
    return {
      get: async (keys) => {
        if (keys == null) return { ...store[area] };
        if (typeof keys === 'string') return keys in store[area] ? { [keys]: store[area][keys] } : {};
        const out = {};
        for (const k of [].concat(keys)) if (k in store[area]) out[k] = store[area][k];
        return out;
      },
      set: async (items) => {
        Object.assign(store[area], JSON.parse(JSON.stringify(items)));
      },
    };
  }

  const chrome = {
    storage: {
      local: makeStorage('local'),
      sync: { get: async () => ({}), set: async () => {} },
      session: makeStorage('session'),
    },
    tabs: {
      query: async (q) => {
        let out = [...tabs.values()];
        if (q && q.windowId != null) out = out.filter((t) => t.windowId === q.windowId);
        return out.map((t) => ({ ...t }));
      },
      get: async (id) => {
        const t = tabs.get(id);
        if (!t) throw new Error('no tab ' + id);
        return { ...t };
      },
      update: async (id, props) => {
        const t = tabs.get(id);
        if (!t) throw new Error('no tab ' + id);
        if (props.url) {
          t.url = props.url;
          redirects.push({ tabId: id, url: props.url });
          e.onBeforeNavigate.fire({ tabId: id, frameId: 0, url: props.url });
        }
        return { ...t };
      },
      remove: async (id) => {
        tabs.delete(id);
        closed.push(id);
      },
      onUpdated: e.onUpdated,
      onActivated: e.onActivated,
      onRemoved: e.onRemoved,
      onReplaced: e.onReplaced,
    },
    windows: {
      WINDOW_ID_NONE: -1,
      onFocusChanged: e.onFocusChanged,
      remove: async (id) => {
        for (const t of [...tabs.values()]) if (t.windowId === id) tabs.delete(t.id);
        closed.push('window:' + id);
      },
    },
    webNavigation: {
      onBeforeNavigate: e.onBeforeNavigate,
      onHistoryStateUpdated: e.onHistoryStateUpdated,
    },
    alarms: { create: async () => {}, get: async () => undefined, onAlarm: e.onAlarm },
    notifications: { create: async (id) => id },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
      setTitle: async () => {},
    },
    runtime: {
      getURL: (p) => `chrome-extension://ff/${p}`,
      onMessage: e.onMessage,
      onConnect: e.onConnect,
      onInstalled: e.onInstalled,
      onStartup: e.onStartup,
      onSuspend: evt(),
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
    parseFloat,
    parseInt,
    isNaN,
    encodeURIComponent,
    decodeURIComponent,
    RegExp,
    Boolean,
    Function,
    FFUtil: Util,
    FFConfig: Config,
    FFEngine: Engine,
    importScripts: () => {},
  };
  scope.self = scope;
  scope.globalThis = scope;

  const code = fs.readFileSync(path.join(EXT, 'background.js'), 'utf8');
  vm.createContext(scope);
  vm.runInContext(code, scope, { filename: 'background.js' });
  await flush();

  function send(message, sender) {
    return new Promise((resolve) => {
      let answered = false;
      e.onMessage.fire(message, sender || { id: 'ff' }, (value) => {
        answered = true;
        resolve(value);
      });
      setTimeout(() => {
        if (!answered) resolve(undefined);
      }, 400);
    });
  }

  return { chrome, e, store, tabs, closed, redirects, addTab, send, flush };
}

const BASE = new Date(2026, 10, 6, 9, 0, 0).getTime();

const SETTINGS = {
  version: 2,
  enabled: true,
  sites: [
    {
      id: 'site_yt',
      pattern: 'youtube.com',
      label: 'YouTube',
      enabled: true,
      cooldownSeconds: 600,
      graceSeconds: 20,
      maxSessionSeconds: 300,
    },
  ],
  defaults: { cooldownSeconds: 600, graceSeconds: 20, maxSessionSeconds: 300 },
  pause: { holdMs: 6000, presets: [5, 15, 30], maxPerDay: 2, minGapMinutes: 30, strict: true },
  behavior: { closeOnBlur: true, blockNewTabs: true, showChip: true, notifyOnEnd: true },
  intervention: { enabled: false },
};

test('endSession closes the active tab even when message.tabId is null', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const w = await bootWorker({ ff_settings: SETTINGS });
  w.addTab('https://example.com/'); // keep a second tab so only the tracked tab closes
  const yt = w.addTab('https://youtube.com/watch?v=1');
  w.e.onBeforeNavigate.fire({ tabId: yt.id, frameId: 0, url: yt.url });
  await w.flush();

  // Move past grace so cooldown applies.
  t.mock.timers.tick(30000);
  const res = await w.send({ type: 'endSession', site: 'youtube.com', tabId: null }, { id: 'ff', tab: { id: yt.id } });
  assert.equal(res.result.ok, true);
  assert.ok(w.closed.includes(yt.id), 'the tracked tab was actually closed');
  assert.ok(res.sites[0].cooldownUntil > Date.now(), 'cooldown started');
});

test('resetStats zeroes all counters without NaN and clears the activity log', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const w = await bootWorker({
    ff_settings: Object.assign({}, SETTINGS, { intervention: { enabled: true, type: 'breath', durationSeconds: 5 } }),
  });
  const tab = w.addTab('https://youtube.com/');
  await w.send({ type: 'interventionDone', outcome: 'close', site: 'youtube.com' }, { id: 'ff', tab: { id: tab.id } });
  let status = await w.send({ type: 'status' });
  assert.equal(status.stats.interventions, 1);
  assert.equal(status.stats.turnedAway, 1);
  assert.ok(status.log.length > 0);

  status = await w.send({ type: 'resetStats' });
  assert.equal(status.stats.interventions, 0);
  assert.equal(status.stats.turnedAway, 0);
  assert.equal(status.stats.intentions, 0);
  assert.equal(status.log.length, 0, 'activity log was cleared');

  // Subsequent intervention must increment cleanly to 1, never NaN.
  await w.send({ type: 'interventionDone', outcome: 'close', site: 'youtube.com' }, { id: 'ff', tab: { id: tab.id } });
  status = await w.send({ type: 'status' });
  assert.equal(status.stats.interventions, 1);
  assert.equal(status.stats.turnedAway, 1);
});

test('mid-visit re-intervention carries a real target URL and walking away starts cooldown', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const cfg = Object.assign({}, SETTINGS, {
    intervention: { enabled: true, type: 'breath', durationSeconds: 5, reinterveneSeconds: 60 },
  });
  const w = await bootWorker({ ff_settings: cfg });
  const tab = w.addTab('https://youtube.com/watch?v=realvideo');

  // Grant initial pass and open the visit via port.
  await w.send({ type: 'interventionDone', outcome: 'continue', site: 'youtube.com' }, { id: 'ff', tab: { id: tab.id } });
  const sent = [];
  const port = {
    name: 'focusfrost',
    sender: { tab: { id: tab.id, windowId: 1 } },
    onMessage: evt(),
    onDisconnect: evt(),
    postMessage: (m) => sent.push(m),
  };
  w.e.onConnect.fire(port);
  port.onMessage.fire({ type: 'hello', host: 'youtube.com', href: tab.url });
  await w.flush();

  // Accumulate 62s of focused heartbeats (in 2s chunks since dt clamps at 3s).
  for (let i = 0; i < 31; i++) {
    t.mock.timers.tick(2000);
    port.onMessage.fire({ type: 'heartbeat', host: 'youtube.com', focused: true });
    await flush();
    if (w.redirects.length) break;
  }

  assert.equal(w.redirects.length, 1, 'doomscroll brake fired');
  const gateUrl = w.redirects[0].url;
  assert.ok(!gateUrl.includes('Promise'), 'target URL must not be a Promise string: ' + gateUrl);
  assert.match(gateUrl, /mode=again/);
  assert.match(gateUrl, /watch%3Fv%3Drealvideo/);

  // Walking away from the re-intervention ends the visit and starts a cooldown.
  await w.send(
    { type: 'interventionDone', outcome: 'close', mode: 'again', site: 'youtube.com' },
    { id: 'ff', tab: { id: tab.id } }
  );
  const status = await w.send({ type: 'status' });
  assert.equal(status.totals.active, 0, 'visit ended');
  assert.ok(status.sites[0].cooldownUntil > Date.now(), 'cooldown started after walking away from brake');
});

test('opening the FocusFrost popup does not blur-close the active tracked tab', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const w = await bootWorker({ ff_settings: SETTINGS });
  w.addTab('https://example.com/');
  const yt = w.addTab('https://youtube.com/');

  const sent = [];
  const contentPort = {
    name: 'focusfrost',
    sender: { tab: { id: yt.id, windowId: 1 } },
    onMessage: evt(),
    onDisconnect: evt(),
    postMessage: (m) => sent.push(m),
  };
  w.e.onConnect.fire(contentPort);
  contentPort.onMessage.fire({ type: 'hello', host: 'youtube.com', href: yt.url });
  await w.flush();

  // Move past grace.
  t.mock.timers.tick(30000);

  // Popup opens.
  const popupPort = { name: 'focusfrost-popup', onMessage: evt(), onDisconnect: evt(), postMessage: () => {} };
  w.e.onConnect.fire(popupPort);

  // Both window focus loss and content-script blur heartbeat happen when popup opens.
  w.e.onFocusChanged.fire(-1);
  contentPort.onMessage.fire({ type: 'heartbeat', host: 'youtube.com', focused: false });
  await w.flush();
  assert.equal(w.closed.length, 0, 'tab stays open while popup is open');

  // Popup closes -> real blur now closes the tab.
  popupPort.onDisconnect.fire();
  w.e.onFocusChanged.fire(-1);
  await w.flush();
  assert.ok(w.closed.includes(yt.id), 'tab closes once popup is gone and user blurs');
});

test('intervention passes survive a service worker restart via chrome.storage.session', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const cfg = Object.assign({}, SETTINGS, {
    intervention: { enabled: true, type: 'breath', durationSeconds: 5 },
  });
  const w1 = await bootWorker({ ff_settings: cfg });
  const tab = w1.addTab('https://youtube.com/');
  await w1.send({ type: 'interventionDone', outcome: 'continue', site: 'youtube.com' }, { id: 'ff', tab: { id: tab.id } });
  await w1.flush();

  // Simulate MV3 worker restart with persisted local + session storage.
  const w2 = await bootWorker(w1.store.local, w1.store.session);
  const tab2 = w2.addTab('https://youtube.com/'); // id === 1, matching tab.id
  assert.equal(tab2.id, tab.id);
  w2.e.onBeforeNavigate.fire({ tabId: tab2.id, frameId: 0, url: tab2.url });
  await w2.flush();
  assert.equal(w2.redirects.length, 0, 'pass survived worker restart and allowed navigation');
});

test('blocked redirect carries target URL and breathePass returns it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const cfg = Object.assign({}, SETTINGS, {
    intervention: { enabled: true, type: 'breath', durationSeconds: 5, breatheToPass: true, breatheMinutes: 5 },
  });
  const w = await bootWorker({
    ff_settings: cfg,
    ff_state: {
      sites: {
        'youtube.com': { cooldownUntil: BASE + 300000, cooldownReason: 'left', session: null },
      },
      pause: { until: 0, usedToday: 0, day: '2026-11-06' },
      stats: { day: '2026-11-06', blocked: 0, sessions: 0, focusSeconds: 0 },
    },
  });
  const targetUrl = 'https://youtube.com/watch?v=keepme';
  const tab = w.addTab(targetUrl);
  w.e.onBeforeNavigate.fire({ tabId: tab.id, frameId: 0, url: targetUrl });
  await w.flush();
  assert.equal(w.redirects.length, 1);
  assert.match(w.redirects[0].url, /target=https%3A%2F%2Fyoutube\.com%2Fwatch%3Fv%3Dkeepme/);

  const pass = await w.send({ type: 'breathePass', site: 'youtube.com', target: targetUrl }, { id: 'ff', tab: { id: tab.id } });
  assert.equal(pass.ok, true);
  assert.equal(pass.url, targetUrl);
});

test('static invariants for settings, intervention, blocked, popup and dashboard overhaul', () => {
  const read = (rel) => fs.readFileSync(path.join(EXT, rel), 'utf8');

  // 1. Focus Hours day button passes (e) parameter
  const sections = read('options/app-sections.js');
  assert.match(sections, /onclick:\s*\(e\)\s*=>\s*\{\s*if \(block\.days\.includes/, 'day toggle receives event param');

  // 2. No hardcoded v1.1 version in options
  assert.doesNotMatch(read('options/options.html'), /v1\.1/);
  assert.doesNotMatch(sections, /Version 1\.1\.0/);
  assert.match(read('options/app.js'), /getManifest\(\)\.version/);

  // 3. Advanced destructive actions use FFHold, not confirm()
  assert.match(read('options/options.html'), /shared\/hold\.js/);
  assert.doesNotMatch(sections, /\bconfirm\(/, 'no raw confirm() prompts in settings');
  assert.match(sections, /FFHold\.create\(/, 'settings uses shared FFHold');

  // 4. Settings -> Pages preview URLs include preview=1
  assert.match(sections, /blocked\.html\?site=youtube\.com&reason=cooldown&preview=1/);
  assert.match(sections, /intervention\.html\?site=youtube\.com&label=YouTube&target=%23&preview=1/);

  // 5. Intervention screen pauses via FFHold, not one-click
  const ivHtml = read('intervention/intervention.html');
  const ivJs = read('intervention/intervention.js');
  assert.match(ivHtml, /shared\/hold\.js/);
  assert.match(ivJs, /FFHold\.create\(/);
  assert.doesNotMatch(ivJs, /el\.pauseBtn\.addEventListener\('click',\s*openPause\)/);
  assert.match(ivJs, /config\.requireIntention/);

  // 6. Blocked page handles schedule without redirect loop and supports preview=1
  const blockedJs = read('blocked/blocked.js');
  assert.match(blockedJs, /if \(reason === 'schedule'\)/);
  assert.match(blockedJs, /params\.get\('preview'\) === '1'/);

  // 7. Mid-hold label protection across popup, blocked, dashboard
  assert.match(read('popup/popup.js'), /if \(isHolding\) return;/);
  assert.match(blockedJs, /if \(hold\.holding\(\)\) return;/);
  assert.match(read('dashboard/dashboard.js'), /if \(clearAll\.holding\(\)\) return;/);

  // 8. Dashboard CSS fixes: 5 metrics grid & dark sim-intention
  const dashCss = read('dashboard/dashboard.css');
  assert.match(dashCss, /repeat\(5,\s*minmax/);
  assert.doesNotMatch(dashCss, /background:\s*rgba\(255,\s*255,\s*255,\s*0\.7\)/);
});

'use strict';

// Created: 2026-11-20 22:30. Synthetic state only; no VS Code or real history.
// Last modified: 2026-11-24 15:08 MSK. Public language-aware extension fixture.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Titles } = require('../titles');

const ID = '00000000-0000-0000-0000-000000000001';
const OTHER = '00000000-0000-0000-0000-000000000002';
const KEY = `openai-codex://route/local/${ID}`;
const DRAFT = 'openai-codex://route/extension/panel/new?sessionTab=synthetic';

function stateContext(saved) {
  return { globalState: {
    get: (key, fallback) => saved.has(key) ? structuredClone(saved.get(key)) : fallback,
    update: async (key, value) => { saved.set(key, structuredClone(value)); },
  } };
}

function titleBinding(key, id) {
  let title = 'Native preview';
  return { key, id, getTitle: () => title, setTitle: value => { title = value; }, rename: async () => {} };
}

test('persisted title state retains identities, custom drafts and unread values across a restart', async () => {
  const saved = new Map([
    ['tabIdentities', { [KEY]: ID }],
    ['customTitles', { [ID]: 'Manual saved title' }],
    ['draftTitles', { [DRAFT]: { title: 'Manual draft', custom: true } }],
    ['unreadSessions', [ID]],
    ['scope', 'all'],
    ['unrelatedFutureKey', { retain: true }],
  ]);
  const options = { isActive: () => false };
  const rows = async () => [{ id: ID, title: 'Late native preview must not replace a manual title' }];
  const first = new Titles(stateContext(saved), rows, () => {}, { appendLine() {} }, options);
  const existing = titleBinding(KEY);
  const draft = titleBinding(DRAFT);
  await first.attach(existing);
  await first.attach(draft);
  assert.equal(existing.getTitle(), 'Manual saved title');
  assert.equal(draft.getTitle(), 'Manual draft');
  first.activity({ id: OTHER, phase: 'completed', turnId: 'synthetic-completion' });
  await first.persist();
  const persisted = structuredClone(Object.fromEntries(saved));
  const restarted = new Titles(stateContext(saved), rows, () => {}, { appendLine() {} }, options);
  assert.equal(restarted.idFor(KEY), ID);
  assert.equal(restarted.custom.get(ID), 'Manual saved title');
  assert.deepEqual(restarted.drafts.get(DRAFT), { title: 'Manual draft', custom: true });
  assert.deepEqual([...restarted.unread].sort(), [ID, OTHER].sort());
  await restarted.persist();
  assert.deepEqual(Object.fromEntries(saved), persisted);
  assert.deepEqual(saved.get('unrelatedFutureKey'), { retain: true });
});

function bridgeFixture({ companion = { id: ID }, missingCompanion = false } = {}) {
  const module = { exports: {} };
  const commands = [];
  const vscode = { window: { state: { focused: true } }, commands: {
    executeCommand: async (name, value) => {
      commands.push({ name, value });
      if (name === 'codexSessionTabs.nativePanel') {
        if (missingCompanion) throw new Error('Synthetic missing companion');
        value.setTitle('Tabs controlled title');
        return companion;
      }
      return undefined;
    },
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../native-bridge.cjs'), 'utf8'), {
    module, require: name => name === 'vscode' ? vscode : require(name), setTimeout, clearTimeout,
  });
  let dispose;
  const panel = {
    title: 'Native initial title', iconPath: 'native-icon', visible: true, webview: {},
    onDidDispose: fn => { dispose = fn; return { dispose() {} }; },
  };
  const owner = {
    subscriptions: [], editorPanels: new Map([[panel, { ready: true }]]),
    codexMcpConnection: { registerProvider: () => ({ dispose() {} }) },
  };
  return { bridge: module.exports, owner, panel, commands,
    uri: { toString: () => KEY }, dispose: () => dispose?.(),
  };
}

test('late native preview cannot overwrite a managed saved or empty draft title', async () => {
  for (const companion of [{ id: ID }, { id: undefined }]) {
    const f = bridgeFixture({ companion });
    await f.bridge.attach(f.owner, f.panel, f.uri, companion.id);
    f.bridge.nativeTitle(f.owner, f.panel, 'Delayed native preview');
    assert.equal(f.panel.title, 'Tabs controlled title');
    f.panel.title = 'Manual later rename';
    f.bridge.nativeTitle(f.owner, f.panel, 'Another delayed native preview');
    assert.equal(f.panel.title, 'Manual later rename');
    f.dispose();
  }
});

test('native title fallback remains functional if the companion is missing', async () => {
  const f = bridgeFixture({ missingCompanion: true });
  await f.bridge.attach(f.owner, f.panel, f.uri, ID);
  f.bridge.nativeTitle(f.owner, f.panel, 'Official fallback title');
  assert.equal(f.panel.title, 'Official fallback title');
  f.dispose();
});

test('native title assignment works before attach and ignores a disposed panel', async () => {
  const f = bridgeFixture();
  f.bridge.nativeTitle(f.owner, f.panel, 'Initial official title');
  assert.equal(f.panel.title, 'Initial official title');
  await f.bridge.attach(f.owner, f.panel, f.uri, ID);
  f.dispose();
  f.panel.title = 'Disposed title';
  f.bridge.nativeTitle(f.owner, f.panel, 'Stale preview after disposal');
  assert.equal(f.panel.title, 'Disposed title');
});

function deferredIconExtension() {
  let resolveIcons;
  const iconsReady = new Promise(resolve => { resolveIcons = resolve; });
  class EventEmitter {
    constructor() { this.listeners = new Set(); }
    event = listener => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
    fire(value) { for (const listener of this.listeners) listener(value); }
    dispose() { this.listeners.clear(); }
  }
  const subscribe = () => ({ dispose() {} });
  const commands = new Map();
  const vscode = {
    EventEmitter, TabInputCustom: class {}, env: { language: 'en' },
    TreeItem: class { constructor(label) { this.label = label; } },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    ThemeColor: class {}, ExtensionMode: { Production: 1, Test: 3 },
    workspace: { workspaceFolders: [], onDidChangeWorkspaceFolders: subscribe,
      getConfiguration: () => ({ get: (_key, fallback) => fallback }) },
    window: {
      state: { focused: false }, onDidChangeWindowState: subscribe,
      tabGroups: { all: [], onDidChangeTabs: subscribe, onDidChangeTabGroups: subscribe },
      createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
      createTreeView: () => ({ visible: false, onDidChangeVisibility: subscribe, dispose() {} }),
      registerUriHandler: subscribe,
    },
    commands: {
      registerCommand(name, handler) { commands.set(name, handler); return { dispose: () => commands.delete(name) }; },
      executeCommand: async (name, ...args) => commands.get(name)?.(...args),
    },
  };
  const context = { ...stateContext(new Map()), subscriptions: [], extensionMode: 3 };
  const module = { exports: {} };
  const localRequire = name => {
    if (name === 'vscode') return vscode;
    if (name === 'node:fs') return { watch: () => ({ close() {} }) };
    if (name === './ui-language') return { activateLanguage: () => ({ ready: Promise.resolve() }) };
    if (name === './badges') return { prepareBadges: () => iconsReady };
    if (name === './sessions') return {
      codexHome: () => '/synthetic', listSessions: async () => [{ id: ID, title: 'Synthetic saved chat' }],
      getSessionStatus: () => ({}), resetSessions() {},
    };
    if (name === './update-ui') return { activateUpdates: () => ({ check: async () => {} }) };
    return name.startsWith('./') ? require(path.join(__dirname, '..', name)) : require(name);
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8'), {
    module, require: localRequire, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
  });
  const api = module.exports.activate(context);
  let disposed = false;
  return { api, resolveIcons, dispose() {
    if (disposed) return;
    disposed = true;
    for (const subscription of [...context.subscriptions].reverse()) subscription.dispose?.();
  } };
}

async function attachWithoutIcons(api, key = KEY, id = ID) {
  let title = 'Native title', icon = 'native icon';
  const writes = [];
  const binding = { key, id, getTitle: () => title, setTitle: value => { title = value; },
    getIcon: () => icon, setUnread: (unread, icons) => { writes.push({ unread, icons }); icon = unread ? icons : 'native icon'; } };
  let deadline;
  try {
    await Promise.race([api.titles.attach(binding), new Promise((_, reject) => {
      deadline = setTimeout(() => reject(Error('Deferred icons blocked the actual extension binding')), 200);
    })]);
  } finally { clearTimeout(deadline); }
  writes.length = 0;
  return writes;
}

test('the actual extension refreshes unread icons after deferred preparation without repainting detached panels', async t => {
  const f = deferredIconExtension();
  t.after(() => f.dispose());
  const current = await attachWithoutIcons(f.api);
  const detached = await attachWithoutIcons(f.api, 'synthetic-detached', OTHER);
  f.api.titles.activity({ id: ID, phase: 'completed', turnId: 'deferred-current' });
  f.api.titles.activity({ id: OTHER, phase: 'completed', turnId: 'deferred-detached' });
  f.api.titles.detach('synthetic-detached');
  assert.equal(f.api.titles.isUnread(ID), true);
  assert.equal(current.length, 0);
  assert.equal(detached.length, 0);
  const icons = { light: { toString: () => 'file:///synthetic/light.svg' }, dark: { toString: () => 'file:///synthetic/dark.svg' } };
  f.resolveIcons(icons);
  await f.api.titles.options.iconsReady;
  assert.equal(current.length, 1);
  assert.equal(current[0].unread, true);
  assert.equal(current[0].icons, icons);
  assert.equal(detached.length, 0);
});

test('the actual extension ignores deferred icon completion after its subscriptions are disposed', async t => {
  const f = deferredIconExtension();
  t.after(() => f.dispose());
  const writes = await attachWithoutIcons(f.api);
  f.api.titles.activity({ id: ID, phase: 'completed', turnId: 'dispose-before-icons' });
  f.dispose();
  f.resolveIcons({ light: 'synthetic light', dark: 'synthetic dark' });
  await f.api.titles.options.iconsReady;
  assert.equal(writes.length, 0);
  assert.equal(f.api.titles.options.icons, undefined);
});

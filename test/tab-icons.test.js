'use strict';
// Synthetic panels only. Last modified: 2026-11-25 17:34 MSK.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const IDS = [1, 2].map(n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`);
const icons = () => ({ light: { toString: () => 'file:///synthetic/orange-light.svg' }, dark: { toString: () => 'file:///synthetic/orange-dark.svg' } });

function fixture({ unread = [], deferred = false } = {}) {
  let resolveIcons, rejectIcons;
  const badgePromise = new Promise((resolve, reject) => { resolveIcons = resolve; rejectIcons = reject; });
  const badgeIcons = icons();
  if (!deferred) resolveIcons(badgeIcons);
  const saved = new Map([['unreadSessions', unread]]), commands = new Map(), errors = [];
  const disposable = () => ({ dispose() {} });
  class EventEmitter { event = disposable; fire() {} dispose() {} }
  class ThemeIcon { constructor(id, color) { this.id = id; this.color = color; } }
  const vscode = { ThemeIcon, ThemeColor: class {}, EventEmitter, TabInputCustom: class {},
    TreeItem: class { constructor(label) { this.label = label; } }, ExtensionMode: { Production: 1 },
    env: { language: 'ru' },
    workspace: { getConfiguration: () => ({ get: () => 'ru' }), workspaceFolders: [], onDidChangeWorkspaceFolders: disposable },
    window: { state: { focused: false }, onDidChangeWindowState: disposable,
      tabGroups: { all: [], onDidChangeTabs: disposable, onDidChangeTabGroups: disposable },
      createOutputChannel: () => ({ appendLine: text => errors.push(text), dispose() {} }),
      createTreeView: () => ({ visible: false, onDidChangeVisibility: disposable, dispose() {} }), registerUriHandler: disposable },
    commands: { registerCommand: (name, fn) => { commands.set(name, fn); return disposable(); },
      executeCommand: async (name, ...args) => commands.get(name)?.(...args) } };
  const context = { subscriptions: [], extensionMode: 3, globalState: {
    get: (key, fallback) => saved.has(key) ? structuredClone(saved.get(key)) : fallback,
    update: async (key, value) => saved.set(key, structuredClone(value)) } };
  const rows = IDS.map(id => ({ id, title: 'Synthetic chat' }));
  const load = (file, overrides = {}) => {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
      module, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
      require: name => name === 'vscode' ? vscode : Object.hasOwn(overrides, name) ? overrides[name]
        : name.startsWith('./') ? require(path.join(__dirname, '..', name)) : require(name) });
    return module.exports;
  };
  const extension = load('extension.js', {
    'node:fs': { watch: () => ({ close() {} }) }, './badges': { prepareBadges: () => badgePromise },
    './sessions': { codexHome: () => '/synthetic', listSessions: async () => rows, getSessionStatus: () => ({}), resetSessions() {} },
    './ui-language': { activateLanguage: () => ({ ready: Promise.resolve() }) }, './update-ui': { activateUpdates: () => ({}) } });
  const api = extension.activate(context), bridge = load('native-bridge.cjs');
  const panels = [];
  const attach = async (index = 0) => {
    let close, icon;
    const original = { light: { toString: () => `file:///synthetic/original-${index}-light.svg` }, dark: { toString: () => `file:///synthetic/original-${index}-dark.svg` } };
    icon = original;
    const writes = [];
    const panel = { title: 'Native', webview: {}, visible: false,
      get iconPath() { return icon; }, set iconPath(value) { writes.push(value); icon = value; },
      onDidDispose: fn => { close = fn; return disposable(); } };
    const owner = { subscriptions: [], editorPanels: new Map([[panel, { ready: true }]]), codexMcpConnection: { registerProvider: disposable } };
    const key = `openai-codex://route/local/${IDS[index]}`;
    await bridge.attach(owner, panel, { toString: () => key }, IDS[index]);
    const result = { panel, original, writes, key, close: () => close() };
    panels.push(result); return result;
  };
  return { api, saved, errors, attach, badgeIcons, resolveIcons, rejectIcons, ThemeIcon,
    activity: (index, phase, turnId = 'turn') => commands.get('codexSessionTabs.nativeActivity')({ id: IDS[index], phase, turnId }),
    dispose: () => { panels.forEach(p => p.close()); context.subscriptions.forEach(s => s.dispose?.()); } };
}

const spin = panel => assert.equal(panel.iconPath.id, 'loading~spin', 'TOP tab icon must spin; a Tree icon alone does not satisfy this assertion');

test('TOP tab icon and Tree icon: start immediately, complete orange, acknowledge exact original through real bridge', async t => {
  const f = fixture(); t.after(f.dispose); await f.api.titles.options.iconsReady;
  const p = await f.attach();
  f.activity(0, 'started'); spin(p.panel);
  assert.equal(f.api.provider.getTreeItem({ id: IDS[0], title: 'Synthetic' }).iconPath.id, 'loading~spin');
  assert.equal(f.api.titles.isUnread(IDS[0]), false);
  f.activity(0, 'completed'); assert.equal(p.panel.iconPath, f.badgeIcons);
  await f.api.titles.persistence; assert.deepEqual(f.saved.get('unreadSessions'), [IDS[0]]);
  f.api.titles.acknowledge(IDS[0]); assert.equal(p.panel.iconPath, p.original);
  await f.api.titles.persistence; assert.deepEqual(f.saved.get('unreadSessions'), []);
});

test('TOP tab icon priority preserves older unread state and caches stable renders and equivalent ThemeIcons', async t => {
  const f = fixture({ unread: [IDS[0]] }); t.after(f.dispose); await f.api.titles.options.iconsReady;
  const p = await f.attach(); assert.equal(p.panel.iconPath, f.badgeIcons);
  const writes = p.writes.length;
  f.api.titles.applyUI(); f.api.titles.applyUI(); assert.equal(p.writes.length, writes);
  f.activity(0, 'started'); spin(p.panel); assert.equal(f.api.titles.isUnread(IDS[0]), true);
  const runningWrites = p.writes.length;
  p.panel.iconPath = new f.ThemeIcon('loading~spin');
  f.api.titles.applyUI(); f.api.titles.applyUI(); assert.equal(p.writes.length, runningWrites + 1);
  p.panel.iconPath = new f.ThemeIcon('wrong');
  f.api.titles.applyUI(); spin(p.panel);
  f.activity(0, 'completed'); assert.equal(p.panel.iconPath, f.badgeIcons);
  assert.equal(f.api.titles.isUnread(IDS[0]), true, 'Render booleans never acknowledge an answer');
});

for (const outcome of ['resolve', 'reject', 'restart', 'read']) {
  test(`TOP tab icon clears spinner before deferred badges ${outcome}; late callback uses current state`, async t => {
    const f = fixture({ deferred: true }); t.after(f.dispose);
    const p = await f.attach();
    f.activity(0, 'started', 'first'); spin(p.panel);
    f.activity(0, 'completed', 'first');
    assert.equal(p.panel.iconPath, p.original, 'Completion restores original immediately while orange SVG is unavailable');
    assert.equal(f.api.titles.isUnread(IDS[0]), true);
    if (outcome === 'restart') { f.activity(0, 'started', 'second'); spin(p.panel); }
    if (outcome === 'read') f.api.titles.acknowledge(IDS[0]);
    if (outcome === 'reject') f.rejectIcons(Error('Synthetic SVG failure'));
    else f.resolveIcons(f.badgeIcons);
    await f.api.titles.options.iconsReady;
    if (outcome === 'restart') spin(p.panel);
    else assert.equal(p.panel.iconPath, outcome === 'resolve' ? f.badgeIcons : p.original);
    assert.equal(f.api.titles.isUnread(IDS[0]), outcome !== 'read');
  });
}

test('TOP tab icons remain independent, restore known running on attach, and never write after close', async t => {
  const f = fixture(); t.after(f.dispose); await f.api.titles.options.iconsReady;
  f.activity(0, 'started', 'restored-running');
  const p = await f.attach(0), other = await f.attach(1); spin(p.panel);
  assert.equal(other.panel.iconPath, other.original);
  f.activity(1, 'started', 'parallel'); spin(other.panel);
  f.activity(0, 'completed', 'restored-running'); assert.equal(p.panel.iconPath, f.badgeIcons); spin(other.panel);
  other.close(); const writes = other.writes.length;
  f.activity(1, 'completed', 'parallel'); f.api.titles.applyUI();
  assert.equal(other.writes.length, writes);
  assert.equal(f.api.titles.bindings.has(other.key), false);
});

test('TOP tab icon returns to its exact original after active completion without changing History identities', async t => {
  const f = fixture(); t.after(f.dispose); await f.api.titles.options.iconsReady;
  const p = await f.attach();
  const identity = f.api.titles.idFor(p.key);
  f.api.titles.options.isActive = id => id === IDS[0];
  f.activity(0, 'started', 'active'); spin(p.panel);
  f.activity(0, 'completed', 'active');
  assert.equal(p.panel.iconPath, p.original);
  assert.equal(f.api.titles.isUnread(IDS[0]), false);
  assert.equal(f.api.titles.idFor(p.key), identity);
  await f.api.titles.persistence;
  assert.deepEqual(f.saved.get('unreadSessions'), []);
  assert.equal(f.saved.get('tabIdentities')[p.key], identity);
});

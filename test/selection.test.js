'use strict';
// Synthetic active-editor events and TreeView API only. Last modified: 2026-11-25 17:34 MSK.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function fixture({ watch = () => ({ close() {} }), timers = {}, inputBox = async () => undefined } = {}) {
  class EventEmitter {
    listeners = new Set(); event = fn => { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; };
    fire(value) { for (const fn of this.listeners) fn(value); } dispose() { this.listeners.clear(); }
  }
  class TabInputCustom { constructor(uri) { this.uri = uri; this.viewType = 'chatgpt.conversationEditor'; } }
  const events = { tabs: new EventEmitter(), groups: new EventEmitter(), visible: new EventEmitter() };
  const subscribe = () => ({ dispose() {} });
  const tabs = ['a', 'b', 'c'].map(letter => {
    const key = `openai-codex://route/extension/panel/new?sessionTab=${letter}`;
    return { label: 'Same label', input: new TabInputCustom({ scheme: 'openai-codex', authority: 'route', path: '/extension/panel/new', toString: () => key }) };
  });
  const first = { tabs: tabs.slice(0, 2), activeTab: tabs[0], viewColumn: 1 };
  const second = { tabs: [tabs[2]], activeTab: tabs[2], viewColumn: 2 };
  const groups = {
    all: [first, second], activeTabGroup: first, onDidChangeTabs: events.tabs.event, onDidChangeTabGroups: events.groups.event,
    async close(tab) {
      for (const group of this.all) group.tabs = group.tabs.filter(item => item !== tab);
      events.tabs.fire({ closed: [tab] });
    },
  };
  const commands = new Map(), calls = [], errors = [];
  let nextReveal, loadGate, focused = 'editor';
  const trees = [];
  const vscode = { EventEmitter, TabInputCustom, ThemeIcon: class { constructor(id) { this.id = id; } }, ThemeColor: class {}, TreeItem: class {}, ExtensionMode: { Production: 1 },
    env: { language: 'ru' },
    workspace: { getConfiguration: () => ({ get: () => 'ru' }), workspaceFolders: [], onDidChangeWorkspaceFolders: subscribe },
    window: { state: { focused: true }, tabGroups: groups, onDidChangeWindowState: subscribe, showInputBox: inputBox,
      createOutputChannel: () => ({ appendLine: message => errors.push(message), dispose() {} }), registerUriHandler: subscribe,
      createTreeView: (_name, { treeDataProvider: provider }) => {
        const tree = { provider, visible: true, selection: [], disposed: false,
          onDidChangeVisibility: events.visible.event, dispose() { this.disposed = true; },
          async reveal(element, options) {
            assert.equal(this.disposed, false);
            assert.equal(typeof provider.getParent, 'function', 'TreeView.reveal requires getParent');
            assert.equal(provider.getParent(element), undefined);
            const current = await provider.getChildren();
            assert.ok(current.includes(element), 'The revealed row is the stable object returned by getChildren');
            const gate = nextReveal; nextReveal = undefined;
            calls.push({ key: element.key, element, options });
            if (gate) await gate.promise;
            if (options.focus) focused = 'tree';
            if (options.select) this.selection = [element];
          } };
        trees.push(tree); return tree;
      } },
    commands: { registerCommand: (name, fn) => { commands.set(name, fn); return subscribe(); }, executeCommand: async (name, ...args) => commands.get(name)?.(...args) } };
  const stateWrites = [];
  const context = { subscriptions: [], extensionMode: 3, globalState: { get: (_key, fallback) => fallback, update: async (key, value) => { stateWrites.push({ key, value }); } } };
  const module = { exports: {} };
  const localRequire = name => {
    if (name === 'vscode') return vscode;
    if (name === 'node:fs') return { watch };
    if (name === './sessions') return { codexHome: () => '/synthetic', listSessions: async () => { if (loadGate) await loadGate.promise; return []; }, getSessionStatus: () => ({}), resetSessions() {} };
    if (name === './badges') return { prepareBadges: async () => undefined };
    if (name === './ui-language') return { activateLanguage: () => ({ ready: Promise.resolve() }) };
    if (name === './update-ui') return { activateUpdates: () => ({}) };
    return name.startsWith('./') ? require(path.join(__dirname, '..', name)) : require(name);
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8'), {
    module, require: localRequire, setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    ...timers,
  });
  const api = module.exports.activate(context), tree = trees[0];
  return { api, tree, calls, errors, tabs, groups, commands, stateWrites, focused: () => focused,
    select(index, kind = 'tabs') { const group = index === 2 ? second : first; group.activeTab = tabs[index]; groups.activeTabGroup = group; events[kind].fire({ changed: [tabs[index]] }); },
    nonCodex() { first.activeTab = { input: {} }; groups.activeTabGroup = first; events.tabs.fire({}); },
    close(index) { for (const group of groups.all) group.tabs = group.tabs.filter(tab => tab !== tabs[index]); events.tabs.fire({ closed: [tabs[index]] }); },
    visibility(value) { tree.visible = value; events.visible.fire({ visible: value }); },
    blockReveal() { const gate = deferred(); nextReveal = gate; return gate; },
    blockLoad() { const gate = deferred(); loadGate = gate; return { resolve() { loadGate = undefined; gate.resolve(); } }; },
    dispose() { for (const subscription of [...context.subscriptions].reverse()) subscription.dispose?.(); } };
}

const key = (f, index) => f.tabs[index].input.uri.toString();

test('history watcher batches only database, WAL and name-index changes and stops on disposal', t => {
  const pending = new Map(), intervals = new Map();
  let next = 0, notify, watchClosed = false, historyUpdates = 0;
  const f = fixture({
    watch(folder, callback) {
      assert.equal(folder, '/synthetic');
      notify = name => callback('change', name);
      return { close() { watchClosed = true; } };
    },
    timers: {
      setTimeout(callback, ms) { pending.set(++next, { callback, ms }); return next; },
      clearTimeout(id) { pending.delete(id); },
      setInterval(callback, ms) { intervals.set(++next, { callback, ms }); return next; },
      clearInterval(id) { intervals.delete(id); },
    },
  });
  t.after(f.dispose);
  f.api.history.onDidChangeTreeData(() => historyUpdates++);
  notify('rollout.jsonl');
  notify('state_5.sqlite-shm');
  assert.equal(pending.size, 0);
  for (const file of ['state_5.sqlite', 'state_5.sqlite-wal', 'session_index.jsonl']) {
    const previous = [...pending.keys()][0];
    notify(file);
    assert.equal(pending.size, 1);
    assert.notEqual([...pending.keys()][0], previous);
    assert.equal([...pending.values()][0].ms, 750);
  }
  const [id, { callback }] = [...pending.entries()][0];
  pending.delete(id);
  callback();
  assert.equal(historyUpdates, 1);
  notify('session_index.jsonl');
  assert.equal(pending.size, 1);
  assert.equal([...intervals.values()][0].ms, 2500);
  f.dispose();
  assert.equal(watchClosed, true);
  assert.equal(pending.size, 0);
  assert.equal(intervals.size, 0);
  assert.equal(historyUpdates, 1);
});

test('closing a stale Open Sessions row preserves the other open tabs', async t => {
  const f = fixture();
  t.after(f.dispose);
  const close = f.commands.get('codexSessionTabs.close');
  const row = (await f.api.provider.getChildren()).find(item => item.key === key(f, 1));
  assert.ok(row);
  await close(row);
  assert.deepEqual(f.groups.all.flatMap(group => group.tabs), [f.tabs[0], f.tabs[2]]);
  await close(row);
  assert.deepEqual(f.groups.all.flatMap(group => group.tabs), [f.tabs[0], f.tabs[2]]);
  assert.equal((await f.api.provider.getChildren()).length, 2);
});

test('canceling the rename input preserves the existing manual title and persistence', async t => {
  let opened = 0;
  const f = fixture({ inputBox: async () => { opened++; return undefined; } });
  t.after(f.dispose);
  const row = (await f.api.provider.getChildren()).find(item => item.key === key(f, 1));
  assert.ok(row);
  const rename = f.commands.get('codexSessionTabs.rename');
  f.api.titles.bindings.set(row.key, { key: row.key });
  assert.equal(await rename(row, 'Existing manual draft title'), 'Existing manual draft title');
  const draftsBefore = [...f.api.titles.drafts];
  assert.ok(draftsBefore.length > 0);
  assert.ok(f.stateWrites.some(({ key, value }) => key === 'draftTitles' && value[row.key]?.title === 'Existing manual draft title'));
  const writeCount = f.stateWrites.length;
  await rename(row);
  assert.equal(opened, 1);
  assert.equal(f.stateWrites.length, writeCount);
  assert.deepEqual([...f.api.titles.drafts], draftsBefore);
});

test('editor title context metadata opens rename input for the clicked tab, not the active tab', async t => {
  const prompts = [];
  const f = fixture({ inputBox: async options => { prompts.push(options); return 'Renamed clicked tab'; } });
  t.after(f.dispose);
  const row = (await f.api.provider.getChildren()).find(item => item.key === key(f, 1));
  const rename = f.commands.get('codexSessionTabs.rename');
  f.api.titles.bindings.set(row.key, { key: row.key });
  const result = await rename(f.tabs[1].input.uri, [{}]);
  assert.equal(result, 'Renamed clicked tab');
  assert.equal(prompts.length, 1);
  assert.equal(f.api.titles.drafts.get(row.key)?.title, 'Renamed clicked tab');
  assert.equal(f.api.titles.drafts.has(key(f, 0)), false);
});

test('canceling an editor-context rename or targeting a closed editor leaves names unchanged', async t => {
  let prompts = 0;
  const f = fixture({ inputBox: async () => { prompts++; return undefined; } });
  t.after(f.dispose);
  const row = (await f.api.provider.getChildren()).find(item => item.key === key(f, 1));
  const rename = f.commands.get('codexSessionTabs.rename');
  f.api.titles.bindings.set(row.key, { key: row.key });
  await rename(row, 'Existing title');
  const writes = f.stateWrites.length;
  await rename(f.tabs[1].input.uri, [{}]);
  assert.equal(prompts, 1);
  assert.equal(f.stateWrites.length, writes);
  assert.equal(f.api.titles.drafts.get(row.key)?.title, 'Existing title');
  f.close(1);
  await rename(f.tabs[1].input.uri, [{}]);
  assert.equal(prompts, 1);
  assert.equal(f.api.titles.drafts.has(key(f, 0)), false);
});

test('editor-context rename sends the entered name and saved conversation ID to Codex', async t => {
  const id = '00000000-0000-0000-0000-000000000001';
  const renames = [];
  const f = fixture({ inputBox: async () => 'Saved conversation name' });
  t.after(f.dispose);
  const row = (await f.api.provider.getChildren()).find(item => item.key === key(f, 1));
  f.api.titles.identities.set(row.key, id);
  f.api.titles.bindings.set(row.key, { key: row.key, id, rename: async (...args) => renames.push(args) });
  const rename = f.commands.get('codexSessionTabs.rename');
  assert.equal(await rename(f.tabs[1].input.uri, {}), 'Saved conversation name');
  assert.deepEqual(renames, [[id, 'Saved conversation name']]);
  assert.equal(f.api.titles.custom.get(id), 'Saved conversation name');
});

test('TOP active tab selects its stable Open Sessions row without focusing the tree, even for identical draft labels', async t => {
  const f = fixture(); t.after(f.dispose); await flush();
  f.select(1); await flush();
  assert.equal(f.tree.selection[0]?.key, key(f, 1));
  assert.equal(f.focused(), 'editor');
  assert.equal(f.calls.at(-1).options.focus, false); assert.equal(f.calls.at(-1).options.select, true);
  const row = f.tree.selection[0], count = f.calls.length;
  f.select(1); await flush();
  assert.equal((await f.api.provider.getChildren()).find(r => r.key === key(f, 1)), row);
  assert.equal(f.calls.length, count, 'Refresh of the same selection does not repeat reveal');
  f.select(2, 'groups'); await flush(); assert.equal(f.tree.selection[0]?.key, key(f, 2));
});

test('hidden Open Sessions stays hidden and synchronizes latest active tab when shown; non-Codex editor causes no reveal', async t => {
  const f = fixture(); t.after(f.dispose); await flush(); f.visibility(false);
  const count = f.calls.length; f.select(1); await flush(); assert.equal(f.calls.length, count);
  f.visibility(true); await flush(); assert.equal(f.tree.selection[0]?.key, key(f, 1));
  const selected = f.tree.selection[0]; f.nonCodex(); await flush();
  assert.equal(f.tree.selection[0], selected, 'Readonly selection has no supported clear API; preserve it outside Codex');
});

test('serialized reveals finish on the latest tab after rapid group and tab changes', async t => {
  const f = fixture(); t.after(f.dispose); await flush();
  const gate = f.blockReveal(); f.select(1); await flush();
  assert.equal(f.calls.at(-1).key, key(f, 1));
  f.select(2, 'groups'); f.select(0); await flush(); gate.resolve(); await flush();
  assert.equal(f.tree.selection[0]?.key, key(f, 0));
  assert.equal(f.calls.at(-1).key, key(f, 0));
  assert.equal(f.focused(), 'editor');
});

for (const finish of ['close', 'dispose', 'newer', 'hidden']) {
  test(`pending row load cannot reveal an obsolete target after ${finish}`, async t => {
    const f = fixture(); t.after(f.dispose); await flush();
    const count = f.calls.length, gate = f.blockLoad(); f.select(1); await flush();
    if (finish === 'close') { f.close(1); f.nonCodex(); }
    else if (finish === 'dispose') f.dispose();
    else if (finish === 'hidden') f.visibility(false);
    else f.select(2, 'groups');
    gate.resolve(); await flush();
    if (finish === 'newer') assert.equal(f.tree.selection[0]?.key, key(f, 2));
    else assert.equal(f.calls.length, count);
    assert.deepEqual(f.errors, []);
    if (finish === 'hidden') { f.visibility(true); await flush(); assert.equal(f.tree.selection[0]?.key, key(f, 1)); }
  });
}

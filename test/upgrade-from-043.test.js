'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { readPublic043 } = require('./temp');

const current = path.resolve(__dirname, '..');
const oldPackage = process.env.CST_PUBLIC_043_VSIX;
const oldSnapshot = process.env.CST_PUBLIC_043_SOURCE;
const published044 = process.env.CST_PUBLISHED_044_VSIX;
const candidate = process.env.CST_PUBLIC_RELEASE_VSIX;
const ID = '00000000-0000-0000-0000-000000000001';
const OTHER_ID = '00000000-0000-0000-0000-000000000002';
const EDITOR = 'chatgpt.conversationEditor';
const savedUri = { scheme: 'openai-codex', authority: 'route', path: '/extension/panel/new', query: 'sessionTab=bound' };
const draftUri = { ...savedUri, query: 'sessionTab=empty' };
const asUri = data => ({ ...data, toString: () =>
  data.scheme + '://' + data.authority + data.path + (data.query ? '?' + data.query : '') });
const savedKey = asUri(savedUri).toString();
const draftKey = asUri(draftUri).toString();
// The public releases ship this exact payload. Archive names never select source files.
const publicPayloadNames = new Set([
  'package.json', 'package.nls.json', 'package.nls.ru.json', 'i18n.js', 'ui-language.js',
  'translations/en.json', 'translations/ru.json', 'extension.js', 'sessions.js', 'titles.js',
  'badges.js', 'native-bridge.cjs', 'update-core.js', 'update-ui.js', 'compatibility.json',
  'README.md', 'README.ru.md', 'LICENSE', 'resources/sessions.svg', 'scripts/native_adapter.py',
  'scripts/renderer_adapter.py', 'scripts/update_package.py', 'scripts/read_history.py', 'test/update-probe.js',
]);

function archivePayload(file) {
  const script = [
    'import base64,io,json,stat,sys,zipfile',
    'payload_names = {"extension/" + name for name in json.loads(sys.argv[1])}',
    'approved = payload_names | {"extension.vsixmanifest", "[Content_Types].xml"}',
    'with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:',
    '    entries = archive.infolist()',
    '    if len(entries) != len(approved) or {entry.orig_filename for entry in entries} != approved:',
    '        raise SystemExit("Unexpected public package member set")',
    '    for entry in entries:',
    '        kind = stat.S_IFMT(entry.external_attr >> 16)',
    '        if entry.is_dir() or kind not in (0, stat.S_IFREG):',
    '            raise SystemExit("Unexpected public package member type")',
    '    print(json.dumps({entry.filename[len("extension/"):]: base64.b64encode(archive.read(entry)).decode("ascii") for entry in entries if entry.filename in payload_names}))',
  ].join('\n');
  const args = ['-B', '-c', script, JSON.stringify([...publicPayloadNames])];
  const payload = JSON.parse(execFileSync('python3', args, { encoding: 'utf8', input: file }));
  return new Map(Object.entries(payload).map(([name, value]) => [name, Buffer.from(value, 'base64')]));
}

function sourceReader(folder) {
  const root = path.resolve(folder);
  const invalidSource = 'Expected a regular file in the approved public source directory';
  assert.ok(fs.realpathSync(root) === root && fs.lstatSync(root).isDirectory(), invalidSource);
  return name => {
    assert.ok(publicPayloadNames.has(name), invalidSource);
    const file = path.join(root, name);
    const expected = fs.lstatSync(file);
    assert.ok(expected.isFile() && fs.realpathSync(file) === file, invalidSource);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const opened = fs.fstatSync(fd);
      assert.ok(opened.isFile() && opened.dev === expected.dev && opened.ino === expected.ino, invalidSource);
      return fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  };
}

function compareSource(payload, folder) {
  const read = sourceReader(folder);
  for (const name of publicPayloadNames) {
    assert.ok(payload.get(name).equals(read(name)), 'Package source differs from the approved public payload');
  }
}

function extensionId(read) {
  const { publisher, name, version } = JSON.parse(read('package.json'));
  return { id: publisher + '.' + name, version };
}

function fixture(read, saved = {}) {
  const commands = new Map();
  const messages = [];
  const pending = [];
  const rows = [ID, OTHER_ID].map(id => ({ id, title: 'Synthetic Codex title ' + id, cwd: '/synthetic' }));
  const group = { tabs: [], viewColumn: 1 };
  const icons = { light: 'synthetic-orange-light', dark: 'synthetic-orange-dark' };
  const update = (key, value) => { saved[key] = structuredClone(value); };
  const subscribe = () => ({ dispose() {} });
  class EventEmitter {
    event = subscribe;
    fire() {}
    dispose() {}
  }
  class TabInputCustom {
    constructor(uri) { Object.assign(this, { uri, viewType: EDITOR }); }
  }
  const vscode = {
    EventEmitter, TabInputCustom, ViewColumn: { Active: -1 }, ExtensionMode: { Test: 3 },
    Uri: { from: asUri },
    TreeItem: class { constructor(label) { this.label = label; } },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    ThemeColor: class {},
    extensions: { getExtension: () => ({ isActive: true, packageJSON: { contributes: { customEditors: [{ viewType: EDITOR }] } } }) },
    env: { language: 'en' },
    workspace: { workspaceFolders: [], getConfiguration: () => ({ get: (_key, fallback) => fallback }),
      onDidChangeWorkspaceFolders: subscribe },
    window: { state: { focused: true }, onDidChangeWindowState: subscribe,
      tabGroups: { all: [group], activeTabGroup: group, onDidChangeTabs: subscribe, onDidChangeTabGroups: subscribe,
        close: async tab => { tab.close(); group.tabs.splice(group.tabs.indexOf(tab), 1); return true; } },
      createOutputChannel: () => ({ appendLine: message => messages.push(message), dispose() {} }),
      createTreeView: () => ({ visible: true, onDidChangeVisibility: subscribe, dispose() {} }),
      registerUriHandler: subscribe,
      showErrorMessage: message => messages.push(message),
    },
    commands: {
      registerCommand(name, callback) { commands.set(name, callback); return subscribe(); },
      async executeCommand(name, ...args) {
        if (name === 'vscode.openWith') {
          group.activeTab = group.tabs.find(tab => tab.input.uri.toString() === args[0].toString())
            || await addTab(args[0]);
          return;
        }
        const result = commands.get(name)?.(...args);
        if (name === 'codexSessionTabs.nativeBind') pending.push(result);
        return result;
      },
    },
  };
  const mocks = {
    vscode,
    'node:fs': { watch: () => ({ close() {} }) },
    './sessions': { listSessions: async () => rows, codexHome: () => '/synthetic', getSessionStatus: () => ({}), resetSessions() {} },
    './badges': { prepareBadges: async () => icons },
    './update-ui': { activateUpdates: () => ({ check: async () => {} }) },
    './ui-language': { activateLanguage: () => ({ ready: Promise.resolve() }) },
  };
  const modules = new Map();
  function load(filename) {
    if (modules.has(filename)) return modules.get(filename).exports;
    const module = { exports: {} };
    modules.set(filename, module);
    const localRequire = name => {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (!name.startsWith('.')) return require(name);
      const relative = path.posix.join(path.posix.dirname(filename), name);
      if (relative.endsWith('.json')) return JSON.parse(read(relative));
      return load(path.posix.extname(relative) ? relative : relative + '.js');
    };
    const wrapped = vm.runInThisContext('(function (module, require) {\n' + read(filename).toString() + '\n})', { filename });
    wrapped(module, localRequire);
    return module.exports;
  }
  let observer;
  const renames = [];
  const owner = { subscriptions: [], editorPanels: new Map(), codexMcpConnection: {
    registerProvider: (_provider, value) => { observer = value; return subscribe(); },
    sendRequest: (_provider, requestId, method, params) => {
      assert.equal(method, 'thread/name/set');
      renames.push(params);
      observer.onResult({ id: requestId, result: {} });
    },
  } };
  const bridge = load('native-bridge.cjs');
  const extension = load('extension.js');
  const context = { subscriptions: [], extensionMode: 3, globalState: {
    get: (key, fallback) => Object.hasOwn(saved, key) ? structuredClone(saved[key]) : fallback,
    update: async (key, value) => update(key, value),
  } };
  const api = extension.activate(context);
  async function addTab(uri) {
    let onDispose;
    const tab = { input: new TabInputCustom(uri), label: 'Synthetic native label', close: () => onDispose() };
    const panel = { webview: {}, visible: true, iconPath: 'native-original',
      get title() { return tab.label; }, set title(value) { tab.label = value; },
      onDidDispose: callback => { onDispose = callback; return subscribe(); },
    };
    tab.panel = panel;
    group.tabs.push(tab);
    owner.editorPanels.set(panel, { ready: true });
    const initialId = uri.path.startsWith('/local/') ? uri.path.slice('/local/'.length) : undefined;
    await bridge.attach(owner, panel, uri, initialId);
    return tab;
  }
  function startRenderer(tab) {
    const binding = api.titles.bindings.get(tab.input.uri.toString());
    assert.equal(binding.isReady(), false);
    bridge.startupPhase(owner, tab.panel.webview, 'renderer_ready');
    assert.equal(binding.isReady(), true);
  }
  return { api, saved, messages, bridge, owner, group, renames, addTab, startRenderer, icons,
    settle: () => Promise.all(pending),
    notify: method => observer.onNotification({ method, params: { threadId: ID, turn: { id: 'synthetic-turn' } } }),
    exec: vscode.commands.executeCommand,
    dispose: () => { for (const value of [...context.subscriptions, ...owner.subscriptions].reverse()) value.dispose?.(); },
  };
}

async function checkUpgrade(t, oldPayload, oldVersion) {
  const readOld = name => oldPayload.get(name);
  let readNew = sourceReader(current);
  if (candidate) {
    const newPayload = archivePayload(fs.readFileSync(candidate));
    compareSource(newPayload, current);
    readNew = name => newPayload.get(name);
  }
  assert.deepEqual(extensionId(readOld), { id: 'kasiaalena.codex-session-tabs', version: oldVersion });
  assert.deepEqual(extensionId(readNew), { id: 'kasiaalena.codex-session-tabs', version: '0.4.5' });

  const old = fixture(readOld); t.after(old.dispose);
  const bound = await old.addTab(asUri(savedUri));
  const draft = await old.addTab(asUri(draftUri));
  old.group.activeTab = draft;
  old.startRenderer(bound); old.startRenderer(draft);
  old.bridge.observe(old.owner, bound.panel.webview, { type: 'mcp-request', request: {
    method: 'turn/start', params: { threadId: ID },
  } });
  await old.settle();
  assert.equal(await old.exec('codexSessionTabs.rename', { key: savedKey, id: ID }, 'My conversation'), 'My conversation');
  assert.equal(await old.exec('codexSessionTabs.rename', { key: draftKey }, 'My draft'), 'My draft');
  assert.deepEqual(old.renames, [{ threadId: ID, name: 'My conversation' }]);
  old.notify('turn/started'); old.notify('turn/completed');
  await old.api.titles.persist();
  const oldState = JSON.stringify(old.saved);
  assert.deepEqual(JSON.parse(oldState), {
    tabIdentities: { [savedKey]: ID }, customTitles: { [ID]: 'My conversation' },
    draftTitles: { [draftKey]: { title: 'My draft', custom: true } }, unreadSessions: [ID],
  });

  async function restore(readState, conversationUri = savedUri) {
    const window = fixture(readNew, JSON.parse(readState)); t.after(window.dispose);
    const restored = await window.addTab(asUri(conversationUri));
    const restoredDraft = await window.addTab(asUri(draftUri));
    window.group.activeTab = restoredDraft;
    window.startRenderer(restored); window.startRenderer(restoredDraft);
    await window.api.titles.options.iconsReady;
    const conversationKey = asUri(conversationUri).toString();
    if (conversationKey === savedKey) {
      assert.equal(window.owner.editorPanels.get(restored.panel).initialRoute, '/local/' + ID);
    }
    assert.equal(window.api.titles.bindings.get(conversationKey).id, ID);
    assert.equal(window.api.titles.bindings.get(draftKey).id, undefined);
    assert.equal(restored.label, 'My conversation');
    assert.equal(restoredDraft.label, 'My draft');
    assert.equal(restored.panel.iconPath, window.icons);
    assert.deepEqual((await window.api.history.getChildren()).map(row => row.id), [OTHER_ID]);
    const open = await window.api.provider.getChildren();
    assert.deepEqual(open.map(row => row.key), [conversationKey, draftKey]);
    assert.equal(window.api.provider.getTreeItem(open[0]).iconPath.id, 'circle-filled');
    return { window, restored, restoredDraft };
  }
  const { window, restored, restoredDraft } = await restore(oldState);
  const originalUri = await window.api.openSession({ id: ID });
  assert.equal(originalUri.toString(), savedKey);
  assert.deepEqual(window.group.tabs, [restored, restoredDraft], 'Opening a stale history row keeps the original tab');
  await window.exec('codexSessionTabs.close', { key: savedKey });
  assert.deepEqual((await window.api.history.getChildren()).map(row => row.id), [ID, OTHER_ID]);
  const reopenedUri = await window.api.openSession({ id: ID });
  assert.equal(reopenedUri.path, '/local/' + ID);
  assert.equal(window.group.tabs.length, 2);
  assert.deepEqual((await window.api.history.getChildren()).map(row => row.id), [OTHER_ID]);
  await window.api.titles.persist();
  const nextState = JSON.stringify(window.saved);
  assert.deepEqual(window.saved.unreadSessions, [ID]);
  const { window: restarted } = await restore(nextState, reopenedUri);
  assert.equal(restarted.api.titles.idFor(savedKey), ID, 'The closed generic URI keeps its proven identity');
  await restarted.api.titles.persist();
  assert.deepEqual(restarted.saved, JSON.parse(nextState));
  for (const fixture of [old, window, restarted]) assert.deepEqual(fixture.messages, []);
}

test('public 0.4.3 state survives candidate upgrade, history reopen and restart', async t => {
  if (!oldPackage) return t.skip('Supply the published 0.4.3 package with CST_PUBLIC_043_VSIX to run this release check.');
  const oldPayload = archivePayload(readPublic043(oldPackage));
  if (oldSnapshot) compareSource(oldPayload, oldSnapshot);
  await checkUpgrade(t, oldPayload, '0.4.3');
});

test('published 0.4.4 state survives candidate upgrade, history reopen and restart', async t => {
  if (!published044 || !candidate) return t.skip('Set CST_PUBLISHED_044_VSIX and CST_PUBLIC_RELEASE_VSIX to check the exact package upgrade.');
  const archive = fs.readFileSync(published044);
  assert.equal(createHash('sha256').update(archive).digest('hex'),
    '7c5f9dec186e26a19c2080255191ea5febeb62cd26dc20916cef41a25c3ad271',
    'The archive must be the exact published public 0.4.4 VSIX');
  await checkUpgrade(t, archivePayload(archive), '0.4.4');
});

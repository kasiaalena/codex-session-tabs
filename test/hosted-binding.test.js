'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const IDS = [1, 2, 3].map(n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`);

function clock() {
  let now = 0, next = 0;
  const jobs = new Map();
  const schedule = (fn, delay, interval = false) => {
    const id = ++next;
    jobs.set(id, { fn, at: now + delay, delay, interval });
    return id;
  };
  return {
    now: () => now,
    setTimeout: (fn, delay) => schedule(fn, delay),
    clearTimeout: id => jobs.delete(id),
    setInterval: (fn, delay) => schedule(fn, delay, true),
    clearInterval: id => jobs.delete(id),
    async tick(ms) {
      const end = now + ms;
      while (true) {
        const first = [...jobs].filter(([, job]) => job.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!first) break;
        const [id, job] = first;
        now = job.at;
        if (job.interval) job.at += job.delay;
        else jobs.delete(id);
        job.fn();
        await Promise.resolve(); await Promise.resolve();
      }
      now = end;
      await Promise.resolve();
    },
  };
}

async function fixture(saved = new Map(), { beforeWrite = async () => {} } = {}) {
  const timers = clock();
  class EventEmitter {
    constructor() { this.listeners = new Set(); }
    event = fn => { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; };
    fire(value) { for (const fn of [...this.listeners]) fn(value); }
    dispose() { this.listeners.clear(); }
  }
  class TabInputCustom {
    constructor(uri) { this.uri = uri; this.viewType = 'chatgpt.conversationEditor'; }
  }
  const events = { tabs: new EventEmitter(), groups: new EventEmitter(), focus: new EventEmitter(), folders: new EventEmitter() };
  const tabs = IDS.map(id => {
    const uri = { scheme: 'openai-codex', authority: 'route', path: `/extension/panel/new`, query: `sessionTab=${id}`, toString: () => `openai-codex://route/extension/panel/new?sessionTab=${id}` };
    return { input: new TabInputCustom(uri), label: 'Synthetic chat' };
  });
  const group = { tabs, activeTab: tabs[0], viewColumn: 1 };
  const commands = new Map();
  const notifications = [];
  let uriHandler;
  const bindingJobs = [];
  const panels = new Map();
  const closeByTab = new Map();
  const icons = { light: { toString: () => 'file:///synthetic/light.svg' }, dark: { toString: () => 'file:///synthetic/dark.svg' } };
  const vscode = {
    ViewColumn: { Active: -1 },
    extensions: { getExtension: () => ({ isActive: true,
      packageJSON: { contributes: { customEditors: [{ viewType: 'chatgpt.conversationEditor' }] } } }) },
    Uri: { from: value => ({ ...value, toString: () => `${value.scheme}://${value.authority}${value.path}${value.query ? '?' + value.query : ''}` }) },
    EventEmitter, TabInputCustom,
    TreeItem: class { constructor(label) { this.label = label; } },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    ThemeColor: class { constructor(id) { this.id = id; } },
    ExtensionMode: { Production: 1, Test: 3 },
    env: { language: 'ru' },
    workspace: {
      workspaceFolders: [], getConfiguration: () => ({ get: (_key, fallback) => fallback }),
      onDidChangeWorkspaceFolders: events.folders.event,
    },
    window: {
      state: { focused: true }, onDidChangeWindowState: events.focus.event,
      tabGroups: { all: [group], activeTabGroup: group, onDidChangeTabs: events.tabs.event, onDidChangeTabGroups: events.groups.event,
        close: async tab => {
          closeByTab.get(tab)?.();
          if (group.activeTab === tab) group.activeTab = tabs[0];
          events.tabs.fire({ closed: [tab], opened: [], changed: [] });
          return true;
        } },
      createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
      registerUriHandler: handler => { uriHandler = handler; return { dispose() {} }; },
      showErrorMessage: async message => { notifications.push(message); },
      createTreeView: () => ({ visible: true, onDidChangeVisibility: new EventEmitter().event, dispose() {} }),
    },
    commands: {
      registerCommand: (name, fn) => { commands.set(name, fn); return { dispose() { commands.delete(name); } }; },
      executeCommand: async (name, ...args) => {
        if (name === 'vscode.openWith') {
          const [uri] = args;
          let tab = tabs.find(tab => tab.input.uri.toString() === uri.toString());
          if (!tab) { tab = { input: new TabInputCustom(uri), label: 'Native' }; tabs.push(tab); }
          group.activeTab = tab; return;
        }
        const result = commands.get(name)?.(...args);
        if (name === 'codexSessionTabs.nativeBind') bindingJobs.push(result);
        return result;
      },
    },
  };
  const rows = IDS.map(id => ({ id, title: 'Synthetic saved conversation ' + id.slice(-1), cwd: '/synthetic', updatedAt: 1 }));
  const context = { subscriptions: [], extensionMode: 3, globalState: {
    get: (key, fallback) => saved.has(key) ? saved.get(key) : fallback,
    update: async (key, value) => { await beforeWrite(key); saved.set(key, value); },
  } };
  const module = { exports: {} };
  const localRequire = name => {
    if (name === 'vscode') return vscode;
    if (name === 'node:fs') return { watch: () => ({ close() {} }) };
    if (name === './sessions') return { codexHome: () => '/synthetic', listSessions: async () => rows, getSessionStatus: () => ({}), resetSessions() {} };
    if (name === './badges') return { prepareBadges: async () => icons };
    if (name === './update-ui') return { activateUpdates: () => ({ check: async () => {} }) };
    if (name === './ui-language') return { activateLanguage: () => ({ ready: Promise.resolve() }) };
    return name.startsWith('./') ? require(path.join(__dirname, '..', name)) : require(name);
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../extension.js'), 'utf8'), {
    module, require: localRequire, ...timers, Date: { now: timers.now },
  });
  const api = module.exports.activate(context);
  await api.titles.options.iconsReady;
  const activateTab = index => { group.activeTab = tabs[index]; events.tabs.fire({ changed: [tabs[index]] }); };
  const bridgeModule = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../native-bridge.cjs'), 'utf8'), {
    module: bridgeModule, require: localRequire, Symbol, ...timers,
  });
  const bridge = bridgeModule.exports;
  let observer;
  const owner = { subscriptions: [], editorPanels: new Map(), codexMcpConnection: {
    registerProvider: (_name, callbacks) => { observer = callbacks; return { dispose() {} }; },
  } };
  const attach = async index => {
    const tab = tabs[index]; let onDispose;
    const panel = { webview: {}, visible: false, iconPath: 'original',
      get title() { return tab.label; }, set title(value) { tab.label = value; },
      onDidDispose: listener => { onDispose = listener; return { dispose() {} }; },
    };
    owner.editorPanels.set(panel, { ready: true });
    const initialId = /^\/local\/([0-9a-f-]+)$/i.exec(tab.input.uri.path)?.[1];
    await bridge.attach(owner, panel, tab.input.uri, initialId);
    const binding = api.titles.bindings.get(tab.input.uri.toString());
    panels.set(index, panel);
    const close = () => { onDispose(); tabs.splice(tabs.indexOf(tab), 1); closeByTab.delete(tab); };
    closeByTab.set(tab, close);
    return { panel, binding, close };
  };
  return { api, saved, commands, timers, events, vscode, attach, activateTab, panels, icons, bridge, owner, tabs, notifications, uriHandler,
    settleBindings: () => Promise.all(bindingJobs),
    activity: (id, phase, turnId = 'synthetic-turn') => observer.onNotification({ method: 'turn/' + phase, params: { threadId: id, turn: { id: turnId } } }),
    dispose: () => { for (const subscription of [...context.subscriptions].reverse()) subscription.dispose?.(); },
  };
}

class RpcTarget {}
class Manager extends RpcTarget {
  #valid = true;
  constructor() { super(); this.calls = []; }
  startConversation(request, options) {
    assert.equal(this.#valid, true);
    let resolve, reject;
    const result = new Promise((yes, no) => { resolve = yes; reject = no; });
    this.calls.push({ request, options, resolve, reject, result });
    return result;
  }
  cancelOpeningMessage(id) { assert.equal(this.#valid, true); this.cancelled = id; }
  [Symbol.dispose]() { this.#valid = false; this.disposed = true; }
}
class Managers extends RpcTarget {
  #account = { syntheticAccount: true };
  openAccount(...args) { this.accountArgs = args; if (this.accountError) throw this.accountError; return this.#account; }
  open(host) { return { status: 'ready', manager: new Manager(), host }; }
  subscribe(host, callback) { callback(this.open(host)); this.notify = () => callback(this.open(host)); return { unsubscribe() {} }; }
}
function connect(f, panel) {
  const native = new Managers();
  const services = { appServerManagers: f.bridge.hostedManagers(native, panel.webview, RpcTarget) };
  // Same selection boundary as the reviewed renderer: hosted service wins over legacy transport.
  const selected = services.appServerManagers == null ? null : services.appServerManagers.open('local').manager;
  return { native, services, manager: selected };
}
async function flush() { for (let count = 0; count < 12; count++) await Promise.resolve(); }

test('registered links focus the list and history, open the correct conversation and reject invalid routes', async t => {
  const f = await fixture(); t.after(f.dispose);
  const focused = [];
  f.commands.set('codexSessionTabs.sessions.focus', () => focused.push('sessions'));
  f.commands.set('codexSessionTabs.history.focus', () => focused.push('history'));
  await f.uriHandler.handleUri({ path: '/sessions' });
  await f.uriHandler.handleUri({ path: '/history' });
  assert.deepEqual(focused, ['sessions', 'history']);
  const initialTabs = f.tabs.length;
  await f.uriHandler.handleUri({ path: '/session/1111' });
  await f.uriHandler.handleUri({ path: '/unrecognized' });
  assert.equal(f.notifications.length, 1);
  assert.equal(f.tabs.length, initialTabs);
  const savedUri = await f.uriHandler.handleUri({ path: '/session/' + IDS[0] });
  assert.equal(savedUri.path, '/local/' + IDS[0]);
  await f.uriHandler.handleUri({ path: '/session/' + IDS[0] });
  assert.equal(f.tabs.length, initialTabs + 1);
  const pending = f.uriHandler.handleUri({ path: '/new' });
  await flush();
  const draft = f.tabs.at(-1);
  assert.equal(draft.input.uri.path, '/extension/panel/new');
  assert.match(draft.input.uri.query, /^sessionTab=/);
  f.api.titles.bindings.set(draft.input.uri.toString(), { isReady: () => true });
  await f.timers.tick(100);
  assert.equal(await pending, draft.input.uri);
});

test('closing a pending draft reports the error through the VS Code notification API', async t => {
  const f = await fixture(); t.after(f.dispose);
  const old = [...f.tabs];
  const pending = f.vscode.commands.executeCommand('codexSessionTabs.nativeNewPanel');
  await flush();
  assert.equal(f.tabs.length, old.length + 1);
  f.tabs.pop();
  await f.timers.tick(100);
  assert.equal((await pending).opened, false);
  assert.deepEqual(f.tabs, old);
  assert.equal(f.notifications.length, 1);
  assert.match(f.notifications[0], /создание нового диалога отменено|new chat.*can[cs]el/i);
});

test('a pending draft times out only after 45 seconds visible and lets the queued draft open', async t => {
  const f = await fixture(); t.after(f.dispose);
  const message = require('../i18n').t('error.newChatTimeout');
  let timedOut = false;
  const first = assert.rejects(f.api.newSession(), { message }).then(() => { timedOut = true; });
  await flush();
  const waiting = f.tabs.at(-1).input.uri;
  let visible = false;
  f.api.titles.bindings.set(waiting.toString(), { isReady: () => false, isVisible: () => visible });
  const count = f.tabs.length;
  const queued = f.api.newSession();

  await f.timers.tick(46000);
  assert.equal(timedOut, false);
  assert.equal(f.tabs.length, count);
  visible = true;
  await f.timers.tick(44900);
  assert.equal(timedOut, false);
  assert.equal(f.tabs.length, count);

  await f.timers.tick(200);
  await flush();
  assert.equal(timedOut, true);
  await first;
  assert.equal(f.tabs.length, count + 1);
  const next = f.tabs.at(-1).input.uri;
  assert.notEqual(next.toString(), waiting.toString());
  f.api.titles.bindings.set(next.toString(), { isReady: () => true });
  await f.timers.tick(100);
  assert.equal(await queued, next);
});

test('foreign resources stay out of the list and an unknown Codex editor is refused', async t => {
  const f = await fixture(); t.after(f.dispose);
  const local = f.tabs[0].input.uri;
  const invalidTabs = [
    new f.vscode.TabInputCustom({ ...local, scheme: 'file' }),
    new f.vscode.TabInputCustom({ ...local, authority: 'foreign' }),
    new f.vscode.TabInputCustom({ ...local, path: '/extension/unrelated' }),
    Object.assign(new f.vscode.TabInputCustom(local), { viewType: 'other.editor' }),
  ];
  const expectedRows = (await f.api.provider.getChildren()).length;
  f.tabs.push(...invalidTabs.map(input => ({ input, label: 'Foreign' })));
  assert.equal((await f.api.provider.getChildren()).length, expectedRows);
  f.vscode.extensions.getExtension = () => ({
    isActive: true, packageJSON: { contributes: { customEditors: [{ viewType: 'changed.editor' }] } },
  });
  const expectedTabs = f.tabs.length;
  assert.equal(await f.uriHandler.handleUri({ path: '/session/' + IDS[0] }), undefined);
  assert.equal(f.notifications.length, 1);
  assert.equal(f.tabs.length, expectedTabs);
});

test('a saved remote URI reuses its own row without binding a draft with the same UUID in its query', async t => {
  const f = await fixture(); t.after(f.dispose);
  const draft = await f.attach(0);
  const id = IDS[0];
  const remote = f.vscode.Uri.from({ scheme: 'openai-codex', authority: 'route', path: `/remote/${id}` });
  await f.vscode.commands.executeCommand('vscode.openWith', remote);
  const remoteTab = f.tabs.at(-1);
  const count = f.tabs.length;
  f.activateTab(0);

  f.bridge.observe(f.owner, draft.panel.webview, { type: 'mcp-request', request: { method: 'thread/read', params: { threadId: id } } });
  await flush();
  const rows = await f.api.provider.getChildren();
  const remoteRow = rows.find(row => row.key === remote.toString());
  const draftRow = rows.find(row => row.key === draft.binding.key);
  assert.equal(remoteRow?.id, id);
  assert.equal(draftRow?.id, undefined);
  assert.equal(draft.binding.id, undefined);
  assert.equal((await f.api.history.getChildren()).some(row => row.id === id), false);

  for (const session of [remoteRow, { id }]) {
    f.activateTab(0);
    assert.equal(await f.vscode.commands.executeCommand('codexSessionTabs.open', session), remote);
    assert.equal(f.vscode.window.tabGroups.activeTabGroup.activeTab, remoteTab);
    assert.equal(f.tabs.length, count);
  }
});

test('selected hosted transport binds the actual extension: title, activity, history, dedup, close and saved identity', async t => {
  const f = await fixture(); t.after(f.dispose);
  const first = await f.attach(0);
  const { manager } = connect(f, first.panel);
  const promise = manager.startConversation({ synthetic: true }, { clientThreadId: 'attempt-1' });
  const call = manager.calls[0];
  assert.equal(promise, call.result, 'Original promise identity is preserved');
  assert.equal(first.binding.id, undefined);
  call.options.afterConversationCreated(IDS[0]);
  call.resolve({ status: 'created', conversationId: IDS[0], firstTurn: { status: 'not-requested' } });
  await promise; await f.settleBindings();
  assert.equal(first.binding.id, IDS[0]);
  assert.match(first.panel.title, /^Synthetic saved conversation/);
  assert.equal((await f.api.history.getChildren()).some(row => row.id === IDS[0]), false);
  f.activity(IDS[0], 'started'); await flush();
  let row = (await f.api.provider.getChildren()).find(row => row.id === IDS[0]);
  assert.equal(f.api.provider.getTreeItem(row).iconPath.id, 'loading~spin');
  f.activity(IDS[0], 'completed'); await flush();
  row = (await f.api.provider.getChildren()).find(row => row.id === IDS[0]);
  assert.equal(f.api.provider.getTreeItem(row).iconPath.id, 'circle-filled');
  assert.equal(first.panel.iconPath, f.icons);
  const count = f.tabs.length;
  await f.api.openSession({ id: IDS[0] });
  assert.equal(f.tabs.length, count, 'A stale history row reveals its already-open draft');
  await f.api.titles.persist();
  const restored = await fixture(f.saved); t.after(restored.dispose);
  const reopenedDraft = await restored.attach(0);
  assert.equal(reopenedDraft.binding.id, IDS[0], 'Only a proven persisted identity can restore a generic URI');
  await f.vscode.commands.executeCommand('codexSessionTabs.close', { key: first.binding.key });
  await flush();
  assert.equal((await f.api.history.getChildren()).some(row => row.id === IDS[0]), true);
  await f.api.openSession({ id: IDS[0] });
  assert.equal(f.tabs.length, count);
  const reopened = await f.attach(f.tabs.findIndex(tab => tab.input.uri.path === `/local/${IDS[0]}`));
  assert.equal(reopened.binding.id, IDS[0]);
  assert.match(reopened.panel.title, /^Synthetic saved conversation/);
  assert.equal((await f.api.history.getChildren()).some(row => row.id === IDS[0]), false);
});

test('two panels, invalid IDs, repeated and conflicting identities never cross-bind', async t => {
  const f = await fixture(); t.after(f.dispose);
  const a = await f.attach(0), b = await f.attach(1);
  const ma = connect(f, a.panel).manager, mb = connect(f, b.panel).manager;
  ma.startConversation({}, {}); mb.startConversation({}, {});
  ma.calls[0].options.afterConversationCreated('not-a-uuid');
  assert.equal(a.binding.id, undefined);
  mb.calls[0].options.onFirstTurnReady({ conversationId: IDS[1], cwd: '/synthetic' });
  ma.calls[0].options.afterConversationCreated(IDS[0]);
  ma.calls[0].options.afterConversationCreated(IDS[0]);
  ma.calls[0].options.onSettled({ status: 'created', conversationId: IDS[2] });
  await flush();
  assert.equal(a.binding.id, IDS[0]); assert.equal(b.binding.id, IDS[1]);
});

test('a later attempt in the same panel supersedes earlier callbacks, without guessing an outcome-unknown ID', async t => {
  const f = await fixture(); t.after(f.dispose);
  const a = await f.attach(0), manager = connect(f, a.panel).manager;
  const first = manager.startConversation({}, { clientThreadId: 'old' });
  manager.calls[0].resolve({ status: 'outcome-unknown', requestId: 'synthetic' });
  await first; assert.equal(a.binding.id, undefined);
  manager.startConversation({}, { clientThreadId: 'new' });
  manager.calls[0].options.onSettled({ status: 'created', conversationId: IDS[0] });
  assert.equal(a.binding.id, undefined);
  manager.calls[1].options.onSettled({ status: 'created', conversationId: IDS[1] });
  await flush(); assert.equal(a.binding.id, IDS[1]);
  assert.equal(manager.calls.length, 2, 'The adapter never retries conversation creation itself');
});

test('cancelled creation without an ID does not bind; authoritative creation survives cancellation and its race', async t => {
  const f = await fixture(); t.after(f.dispose);
  const a = await f.attach(0), b = await f.attach(1), c = await f.attach(2);
  const ma = connect(f, a.panel).manager, mb = connect(f, b.panel).manager, mc = connect(f, c.panel).manager;
  ma.startConversation({}, { clientThreadId: 'cancel-before' });
  ma.cancelOpeningMessage('cancel-before');
  ma.calls[0].options.onSettled({ status: 'failed', message: 'cancelled before creation' });
  assert.equal(a.binding.id, undefined);
  mb.startConversation({}, { clientThreadId: 'cancel-after' });
  mb.calls[0].options.afterConversationCreated(IDS[1]);
  mb.cancelOpeningMessage('cancel-after');
  mb.calls[0].options.onSettled({ status: 'created', conversationId: IDS[1], firstTurn: { status: 'not-started' } });
  await flush(); assert.equal(b.binding.id, IDS[1]);
  mc.startConversation({}, { clientThreadId: 'cancel-race' });
  mc.cancelOpeningMessage('cancel-race');
  mc.calls[0].options.onSettled({ status: 'created', conversationId: IDS[2], firstTurn: { status: 'not-started' } });
  await flush(); assert.equal(c.binding.id, IDS[2], 'Cancellation is not proof that the server never created the conversation');
});

test('closed panels, disposed capabilities and replaced hosted managers reject old callbacks', async t => {
  const f = await fixture(); t.after(f.dispose);
  const a = await f.attach(0), b = await f.attach(1), c = await f.attach(2);
  const ma = connect(f, a.panel).manager, mb = connect(f, b.panel).manager;
  const connection = connect(f, c.panel), mc = connection.manager;
  ma.startConversation({}, {}); mb.startConversation({}, {}); mc.startConversation({}, {});
  a.close(); mb[Symbol.dispose]();
  const replacement = connection.services.appServerManagers.open('local').manager;
  ma.calls[0].options.afterConversationCreated(IDS[0]);
  mb.calls[0].options.afterConversationCreated(IDS[1]);
  mc.calls[0].options.afterConversationCreated(IDS[2]);
  assert.equal(a.binding.id, undefined); assert.equal(b.binding.id, undefined); assert.equal(c.binding.id, undefined);
  replacement.startConversation({}, {});
  replacement.calls[0].options.afterConversationCreated(IDS[2]);
  await flush(); assert.equal(c.binding.id, IDS[2]);
});

test('callback capabilities retain dup/dispose, original errors, result identity and late settlement', async t => {
  const f = await fixture(); t.after(f.dispose);
  const a = await f.attach(0), manager = connect(f, a.panel).manager;
  const stats = { dup: 0, disposed: 0, calls: 0 };
  const capability = () => {
    let disposed = false;
    const callback = () => { assert.equal(disposed, false); stats.calls++; throw new Error('original callback error'); };
    callback.dup = () => { stats.dup++; return capability(); };
    callback[Symbol.dispose] = () => { assert.equal(disposed, false); disposed = true; stats.disposed++; };
    return callback;
  };
  const original = capability();
  const pending = manager.startConversation({}, { afterConversationCreated: original });
  const call = manager.calls[0];
  const retained = call.options.afterConversationCreated.dup();
  original[Symbol.dispose]();
  call.resolve({ status: 'outcome-unknown', requestId: 'synthetic' });
  assert.equal((await pending).status, 'outcome-unknown');
  assert.throws(() => retained(IDS[0]), /original callback error/);
  retained[Symbol.dispose]();
  await flush();
  assert.equal(a.binding.id, IDS[0]);
  assert.deepEqual(stats, { dup: 1, disposed: 2, calls: 1 });
});

test('hosted service open and subscribe preserve RPC type, per-open instances, callbacks and native errors', async t => {
  const f = await fixture(); t.after(f.dispose);
  const a = await f.attach(0), connection = connect(f, a.panel);
  const service = connection.services.appServerManagers;
  assert.ok(service instanceof RpcTarget);
  assert.equal(Object.hasOwn(service, 'open'), false);
  assert.equal(Object.hasOwn(service, 'openAccount'), false);
  const account = connection.native.openAccount('local');
  assert.equal(service.openAccount('local', 'extra'), account, 'Account capability identity and original private receiver are preserved');
  assert.deepEqual(connection.native.accountArgs, ['local', 'extra']);
  connection.native.accountError = new Error('original account failure');
  assert.throws(() => service.openAccount('local'), error => error === connection.native.accountError);
  connection.native.accountError = undefined;
  let subscribed;
  const subscription = service.subscribe('local', value => { subscribed = value; });
  assert.equal(typeof subscription.unsubscribe, 'function');
  assert.ok(subscribed.manager instanceof RpcTarget);
  assert.equal(Object.hasOwn(subscribed.manager, 'startConversation'), false);
  assert.notEqual(subscribed.manager, connection.manager);
  const promise = subscribed.manager.startConversation({ marker: 'same object' }, {});
  const failure = new Error('native error'); subscribed.manager.calls[0].reject(failure);
  await assert.rejects(promise, error => error === failure);
  assert.equal(a.binding.id, undefined);
  const callbackFailure = new Error('subscription callback');
  assert.throws(() => service.subscribe('local', () => { throw callbackFailure; }), error => error === callbackFailure);
});

test('legacy user-message binding remains supported and unbound old drafts are never guessed', async t => {
  const f = await fixture(); t.after(f.dispose);
  const a = await f.attach(0), b = await f.attach(1);
  f.bridge.observe(f.owner, a.panel.webview, { type: 'mcp-request', request: { method: 'turn/start', params: { threadId: IDS[0] } } });
  await flush(); assert.equal(a.binding.id, IDS[0]);
  await f.api.titles.sync();
  assert.equal(b.binding.id, undefined);
  assert.match(b.panel.title, /^Новый диалог/);
  assert.equal((await f.api.history.getChildren()).some(row => row.id === IDS[1]), true);
});

test('auxiliary binding rejection is contained and retryable while original callback rejection is preserved', async t => {
  const f = await fixture(); t.after(f.dispose);
  const a = await f.attach(0), manager = connect(f, a.panel).manager;
  const bind = f.commands.get('codexSessionTabs.nativeBind');
  f.commands.set('codexSessionTabs.nativeBind', async () => { throw new Error('synthetic companion failure'); });
  const callbackError = new Error('original async callback failure');
  const callbackPromise = Promise.reject(callbackError);
  callbackPromise.catch(() => {});
  manager.startConversation({}, { afterConversationCreated: () => callbackPromise });
  const returned = manager.calls[0].options.afterConversationCreated(IDS[0]);
  assert.equal(returned, callbackPromise);
  await assert.rejects(returned, error => error === callbackError);
  await flush(); assert.equal(a.binding.id, undefined);
  f.commands.set('codexSessionTabs.nativeBind', bind);
  manager.calls[0].options.onSettled({ status: 'created', conversationId: IDS[0] });
  await flush(); assert.equal(a.binding.id, IDS[0]);
});

test('activity arriving before a late hosted identity is reflected immediately and focused reading clears completion', async t => {
  const f = await fixture(); t.after(f.dispose);
  const a = await f.attach(0), b = await f.attach(1);
  const ma = connect(f, a.panel).manager, mb = connect(f, b.panel).manager;
  ma.startConversation({}, {}); mb.startConversation({}, {});
  f.activity(IDS[0], 'started', 'early-running');
  ma.calls[0].options.afterConversationCreated(IDS[0]);
  await f.settleBindings();
  let row = (await f.api.provider.getChildren()).find(row => row.id === IDS[0]);
  assert.equal(f.api.provider.getTreeItem(row).iconPath.id, 'loading~spin');
  f.activity(IDS[1], 'started', 'early-completed');
  f.activity(IDS[1], 'completed', 'early-completed');
  assert.equal(f.api.titles.isUnread(IDS[1]), true);
  b.panel.visible = true;
  f.bridge.startupPhase(f.owner, b.panel.webview, 'renderer_ready');
  f.activateTab(1);
  mb.calls[0].options.onSettled({ status: 'created', conversationId: IDS[1], firstTurn: { status: 'completed' } });
  await f.settleBindings();
  row = (await f.api.provider.getChildren()).find(row => row.id === IDS[1]);
  assert.equal(f.api.provider.getTreeItem(row).iconPath.id, 'circle-filled');
  await f.timers.tick(1000);
  assert.equal(f.api.titles.isUnread(IDS[1]), false);
  assert.equal(b.panel.iconPath, 'original');
});

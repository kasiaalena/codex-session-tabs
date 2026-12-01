'use strict';
require('../i18n').setLanguage('ru');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { makeTemp } = require('./temp');

async function runner(exportName = 'runChild') {
  const file = path.resolve(__dirname, '../update-ui.js');
  const nativeRequire = createRequire(file);
  const module = { exports: {} };
  vm.runInNewContext(await fs.readFile(file, 'utf8'), {
    module, process, setTimeout, clearTimeout, Buffer,
    require: name => name === 'vscode' ? {} : nativeRequire(name),
  });
  return module.exports[exportName];
}

test('a final probe report closes an unresponsive isolated process; a partial report times out', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'cst-process-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const runChild = await runner();
  const report = path.join(folder, 'report.json');
  const childCode = `const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(process.argv[1],JSON.stringify({finished:process.argv[2]==='final',pid:process.pid}));setInterval(()=>{},1000);`;
  const completed = async () => JSON.parse(await fs.readFile(report, 'utf8')).finished === true;
  await runChild(process.execPath, ['-e', childCode, report, 'final'], { timeout: 5000, resultReady: completed });
  const { pid } = JSON.parse(await fs.readFile(report, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  await fs.rm(report);
  await assert.rejects(runChild(process.execPath, ['-e', childCode, report, 'partial'],
    { timeout: 500, resultReady: completed }), /превысила допустимое время/);
  const partial = JSON.parse(await fs.readFile(report, 'utf8'));
  assert.throws(() => process.kill(partial.pid, 0), { code: 'ESRCH' });
});

test('a final report cannot override user cancellation or an elapsed deadline', async () => {
  const runChild = await runner();
  const controller = new AbortController();
  await assert.rejects(runChild(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    signal: controller.signal,
    resultReady: async () => { controller.abort(); return true; },
  }), /отменена/);
  await assert.rejects(runChild(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
    timeout: 50,
    resultReady: async () => true,
  }), /превысила допустимое время/);
});


test('Preview consent distinguishes pending verification and limited interface evidence in both languages', async () => {
  const { setLanguage, t: translate } = require('../i18n');
  const message = await runner('confirmationMessage');
  try {
    for (const language of ['en', 'ru']) {
      setLanguage(language);
      for (const restoring of [false, true]) {
        const base = translate(restoring ? 'update.confirmRestore' : 'update.confirmInstall', { version: 'synthetic' });
        assert.equal(message('synthetic', restoring, {}), base);
        assert.equal(message('synthetic', restoring, { preview: true, tabsVerified: false }), `${base} ${translate('update.previewPending')}`);
        assert.equal(message('synthetic', restoring, { preview: true, tabsVerified: true }), `${base} ${translate('update.previewNotice')}`);
      }
    }
  } finally { setLanguage('ru'); }
});

test('Production health checks preserve trial warnings and deduplicate notifications through trial and legacy status transitions', async t => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'production-health-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.resolve(__dirname, '../update-ui.js');
  const nativeRequire = createRequire(file); const module = { exports: {} };
  // Only this synthetic health fixture is treated as interface-verified.
  const profiles = require('../compatibility.json').map(profile => ({ ...profile, tabsVerified: true }));
  const shown = []; const errors = []; const bar = { show() {}, dispose() {} };
  let health = { status: 'ready', version: '26.1117.31558', message: 'Trial adapter checked.' };
  const disposable = () => ({ dispose() {} });
  const vscode = { StatusBarAlignment: { Right: 1 }, ExtensionMode: { Production: 1, Test: 3 },
    window: { createStatusBarItem: () => bar,
      showInformationMessage: async text => { shown.push(text); },
      showWarningMessage: async text => { shown.push(text); } },
    commands: { registerCommand: disposable },
    extensions: { getExtension: () => ({ extensionPath: folder }), onDidChange: disposable } };
  vm.runInNewContext(await fs.readFile(file, 'utf8'), { module, process, Buffer, setTimeout, clearTimeout, setInterval, clearInterval,
    require: name => name === 'vscode' ? vscode : name === './compatibility.json' ? profiles : name === './update-core'
      ? { profileFor: nativeRequire('./update-core').profileFor, UpdateManager: class { async recovery() { return undefined; } }, inspectInstalled: async () => ({ ...health }) }
      : nativeRequire(name) });
  const context = { extensionPath: path.resolve(__dirname, '..'), extensionMode: 1, globalState: { get: () => path.dirname(folder), update: async () => {} }, globalStorageUri: { fsPath: folder }, subscriptions: [] };
  const api = module.exports.activateUpdates(context, { appendLine: text => errors.push(text) }, () => false);
  try {
    assert.equal((await api.check()).status, 'ready');
    assert.equal(bar.tooltip, 'Trial adapter checked.');
    await api.check(); assert.equal(shown.length, 0);
    health = { status: 'changed', version: '26.1117.31558', message: 'Changed adapter.' };
    assert.equal((await api.check()).status, 'changed'); await api.check(); assert.equal(shown.length, 1);
    health = { status: 'ready', version: '26.1021.22027', message: 'Legacy adapter checked.' };
    assert.equal((await api.check()).status, 'ready'); assert.equal(bar.tooltip, 'Legacy adapter checked.');
    await api.check(); assert.equal(shown.length, 2);
    assert.deepEqual(errors, []);
  } finally { for (const subscription of context.subscriptions) subscription.dispose(); }
});

for (const language of ['en', 'ru']) {
  test(`verified-file pending status is informational without Restore in automatic and manual UI (${language})`, async t => {
    const { setLanguage } = require('../i18n'); setLanguage(language);
    const file = path.resolve(__dirname, '../update-ui.js');
    const nativeRequire = createRequire(file), module = { exports: {} }, commands = new Map(), shown = [], calls = [];
    const allProfiles = require('../compatibility.json');
    let health = { status: 'tabs-unverified', version: '26.1117.31558', message: 'Exact-file candidate requires isolated verification.' };
    const disposable = () => ({ dispose() {} }), bar = { show() {}, dispose() {} };
    const vscode = { StatusBarAlignment: { Right: 1 }, ExtensionMode: { Production: 1, Test: 3 },
      window: { createStatusBarItem: () => bar,
        showInformationMessage: async (...args) => { shown.push({ kind: 'info', args }); },
        showWarningMessage: async (...args) => { shown.push({ kind: 'warning', args }); } },
      commands: { registerCommand: (name, fn) => { commands.set(name, fn); return disposable(); } },
      extensions: { getExtension: () => ({ extensionPath: '/synthetic/vendor' }), onDidChange: disposable } };
    const core = nativeRequire('./update-core');
    vm.runInNewContext(await fs.readFile(file, 'utf8'), { module, process, Buffer, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
      require: name => name === 'vscode' ? vscode : name === './compatibility.json' ? allProfiles : name === './update-core' ? {
        profileFor: core.profileFor,
        UpdateManager: class {
          constructor(options) { assert.ok(options.profiles.some(profile => profile.tabsVerified === false)); }
          async recovery() { calls.push('recovery'); }
          async run() { calls.push('run'); }
          async restore() { calls.push('restore'); }
        },
        inspectInstalled: async (_folder, profiles) => { assert.ok(profiles.some(profile => profile.tabsVerified === false)); return { ...health }; },
      } : nativeRequire(name) });
    const context = { extensionPath: path.resolve(__dirname, '..'), extensionMode: 1, globalState: { get: () => '/synthetic', update: async () => {} }, globalStorageUri: { fsPath: '/synthetic/storage' }, subscriptions: [] };
    const api = module.exports.activateUpdates(context, { appendLine() {} }, () => false);
    t.after(() => { for (const subscription of context.subscriptions) subscription.dispose(); setLanguage('ru'); });
    await api.check(); await commands.get('codexSessionTabs.updateStatus')();
    assert.ok(shown.length >= 2);
    assert.ok(shown.every(message => message.kind === 'info' && message.args.length === 1), 'Pending automatic/manual messages never offer Restore or Check/update');
    assert.match(bar.text, /\$\(info\)/); assert.doesNotMatch(bar.text, /warning/);
    assert.deepEqual(calls, ['recovery']);
    health = { status: 'changed', version: health.version, message: 'Changed files' };
    await api.check(); assert.equal(shown.at(-1).kind, 'warning'); assert.equal(shown.at(-1).args.length, 1);
    await commands.get('codexSessionTabs.updateStatus')(); assert.equal(shown.at(-1).kind, 'warning');
    health = { status: 'unsupported', version: 'unknown', message: 'Unknown version' };
    await api.check(); assert.equal(shown.at(-1).kind, 'warning');
    assert.ok(calls.every(call => call === 'recovery'));
    assert.equal(calls.length, 4);
  });
}

async function commandFixture(t, initialHealth, useInstaller = false) {
  const storage = await makeTemp('update-command-');
  t.after(() => fs.rm(storage, { recursive: true, force: true }));
  const source = path.resolve(__dirname, '../update-ui.js');
  const nativeRequire = createRequire(source), module = { exports: {} };
  const commands = new Map(), dialogs = [], processes = [], pipeline = [], deadlines = [];
  let health = initialHealth, latest = '27.0.0', installed = '26.1117.31558', preflight = 'original', busy = false;
  const disposable = () => ({ dispose() {} });
  const state = new Map([['codexExtensionsRoot', storage]]);
  let reply = () => undefined;
  const show = kind => async (...args) => { dialogs.push({ kind, args }); return reply(kind, args); };
  const vscode = { env: {}, StatusBarAlignment: { Right: 1 }, ExtensionMode: { Production: 1, Test: 3 },
    ProgressLocation: { Notification: 1 },
    Uri: { file: file => file },
    window: { createStatusBarItem: () => ({ show() {}, dispose() {} }),
      showInformationMessage: show('info'), showWarningMessage: show('warning'), showErrorMessage: show('error'),
      withProgress: (_options, action) => action({}, { onCancellationRequested: disposable }) },
    commands: { registerCommand: (name, action) => { commands.set(name, action); return disposable(); },
      executeCommand: async name => { pipeline.push(name); } },
    extensions: { getExtension: () => ({ extensionPath: path.join(storage, 'vendor') }), onDidChange: disposable } };
  const token = 'a'.repeat(64);
  const spawn = (_binary, args) => {
    const mode = args.find(arg => ['--latest', '--inspect-attachment', '--attach'].includes(arg));
    assert.ok(mode, 'The mock may only substitute Marketplace metadata or the attachment subprocess');
    processes.push(mode);
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    queueMicrotask(() => {
      if (mode === '--attach') assert.equal(args.at(-1), token);
      child.stdout.emit('data', JSON.stringify(mode === '--latest' ? { latest } : { status: preflight, token, version: installed }));
      child.emit('exit', 0);
    });
    return child;
  };
  const core = nativeRequire('./update-core');
  vm.runInNewContext(await fs.readFile(source, 'utf8'), {
    module, Buffer, AbortController,
    setTimeout: (action, ms) => { deadlines.push(ms); return setTimeout(action, ms); },
    clearTimeout, setInterval: () => 0, clearInterval() {},
    process: { platform: 'darwin', arch: 'arm64', env: {} },
    require: name => name === 'vscode' ? vscode : name === 'node:child_process' ? { spawn }
      : name === './update-core' ? { ...core, inspectInstalled: async () => ({ ...health }),
        readInstalledVersion: async () => installed } : nativeRequire(name),
  });
  const context = { extensionPath: path.resolve(__dirname, '..'), extensionMode: 1, subscriptions: [],
    globalStorageUri: { fsPath: storage }, globalState: { get: key => state.get(key), update: async (key, value) => state.set(key, value) } };
  const api = module.exports.activateUpdates(context, { appendLine() {} }, () => busy);
  t.after(() => context.subscriptions.forEach(item => item.dispose()));
  for (const method of ['download', 'prepare', 'verifyCandidate', 'probe', 'install']) {
    if (useInstaller && method === 'install') continue;
    api.manager[method] = async () => { pipeline.push(method); assert.fail('A blocked or attachment-only command entered the package pipeline'); };
  }
  await api.check();
  return { api, storage, commands, dialogs, processes, pipeline, deadlines, setHealth: value => { health = value; },
    setInstalled: value => { installed = value; }, setBusy: value => { busy = value; },
    setLatest: value => { latest = value; }, setReply: value => { reply = value; },
    setPreflight: value => { preflight = value; } };
}

test('palette and shield reject unknown Marketplace versions and older targets without entering the package pipeline', async t => {
  const { t: translate } = require('../i18n');
  const f = await commandFixture(t, { status: 'changed', version: '26.1021.22027', message: 'Drift' });
  const update = f.commands.get('codexSessionTabs.checkUpdate');
  const shield = f.commands.get('codexSessionTabs.updateStatus');
  f.setReply((kind, args) => kind === 'warning' && args.includes(translate('action.checkUpdate')) ? translate('action.checkUpdate') : undefined);
  assert.equal((await update()).status, 'unsupported');
  assert.equal((await shield()).status, 'unsupported');
  f.setLatest('26.1117.31558');
  assert.equal((await update()).status, 'unsupported', 'Known attachment-only profile is not a managed fallback');
  f.setLatest('26.1120.50957');
  assert.equal((await update()).status, 'unsupported', 'The attachment-only profile cannot reach the managed package pipeline');
  f.setLatest('26.1021.22027');
  for (const installed of ['26.1117.31558', '26.1120.50957']) {
    f.setInstalled(installed);
    for (const entry of [update, shield]) {
      const result = await entry();
      assert.equal(result.status, 'error');
      assert.ok(result.message.indexOf(installed) >= 0);
      assert.ok(result.message.indexOf('26.1021.22027') > result.message.indexOf(installed));
    }
  }
  const attach = f.commands.get('codexSessionTabs.attach');
  assert.equal((await attach()).status, 'cancelled', 'Attachment asks for confirmation independently of the managed package gate');
  assert.deepEqual(f.processes, [...Array(8).fill('--latest'), '--inspect-attachment']);
  assert.deepEqual(f.pipeline, []);
});

test('restore palette, warning and shield only use a separately verified receipt and never fall back to update', async t => {
  const { t: translate } = require('../i18n');
  const f = await commandFixture(t, { status: 'ready', version: '26.1117.31558', message: 'Initial' });
  const restore = f.commands.get('codexSessionTabs.restoreCodex');
  const shield = f.commands.get('codexSessionTabs.updateStatus');
  f.setReply((kind, args) => kind === 'warning' && args.includes(translate('action.restoreCodex')) ? translate('action.restoreCodex') : undefined);
  f.setHealth({ status: 'unsupported', version: '27.0.0', message: 'Unknown' });
  await f.api.check();
  assert.equal(f.dialogs.at(-1).args.length, 1, 'Automatic warning has no misleading Restore button without a receipt');
  assert.equal((await restore()).status, 'error');
  assert.equal((await shield()).status, 'unsupported');
  assert.deepEqual(f.processes, []);
  const restoreCalls = [];
  f.api.manager.recovery = async () => ({ version: '26.1021.22027' });
  f.api.manager.restore = async () => { restoreCalls.push('restore'); return { status: 'cancelled' }; };
  f.setHealth({ status: 'changed', version: '27.0.0', message: 'Damaged' });
  await f.api.check();
  assert.deepEqual(restoreCalls, ['restore']);
  f.setReply((kind, args) => kind === 'warning' && args.includes(translate('action.restore')) ? translate('action.restore') : undefined);
  assert.equal((await shield()).status, 'cancelled');
  assert.deepEqual(restoreCalls, ['restore', 'restore']);
  assert.deepEqual(f.processes, []);
  assert.deepEqual(f.pipeline, []);
});

test('attachment command checks consent, active replies and installed version again before applying', async t => {
  const { t: translate } = require('../i18n');
  const f = await commandFixture(t, { status: 'tabs-unverified', version: '26.1117.31558', message: 'Preview' });
  const attach = f.commands.get('codexSessionTabs.attach');
  const accept = (_kind, args) => args.includes(translate('action.attach')) ? translate('action.attach') : undefined;
  assert.equal((await attach()).status, 'cancelled');
  assert.deepEqual(f.processes, ['--inspect-attachment']);
  f.setPreflight('attached');
  assert.equal((await attach()).status, 'already-attached');
  f.setPreflight('original');
  f.setReply((kind, args) => { if (args[1]?.modal) f.setBusy(true); return accept(kind, args); });
  assert.equal((await attach()).status, 'error');
  f.setBusy(false);
  f.setReply((kind, args) => { if (args[1]?.modal) f.setInstalled('27.0.0'); return accept(kind, args); });
  assert.equal((await attach()).status, 'error');
  assert.deepEqual(f.processes, Array(4).fill('--inspect-attachment'));
  f.setInstalled('26.1117.31558');
  f.setReply(accept);
  assert.equal((await attach()).status, 'attached');
  assert.deepEqual(f.processes.slice(-2), ['--inspect-attachment', '--attach']);
  assert.deepEqual(f.deadlines, Array(5).fill(30000), 'The read-only preflights have timeouts; the writer must finish or roll back');
  assert.equal(f.api.status.status, 'reload-required');
  assert.deepEqual(f.pipeline, [], 'The attachment does not run a package installer or reload automatically');
});

test('an exact on-disk replacement succeeds and requests reload even when the registry does not pin it', async t => {
  const version = '26.1117.31558';
  const f = await commandFixture(t, { status: 'tabs-unverified', version, integrity: true, message: 'Preview' }, true);
  const registry = path.join(f.storage, 'extensions.json');
  for (const metadata of [undefined, { pinned: false }]) {
    await fs.writeFile(registry, JSON.stringify([{ identifier: { id: 'openai.chatgpt' },
      version, relativeLocation: 'vendor', metadata }]));
    await f.api.manager.install(path.join(f.storage, 'checked.vsix'), version);
    assert.equal((await f.api.check()).status, 'reload-required');
  }
  assert.deepEqual(f.pipeline, Array(2).fill('workbench.extensions.installExtension'));
});

test('the production probe enters native UI checks only for exact package integrity, regardless of prior tab verification', async t => {
  const folder = await makeTemp('production-probe-');
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const file = path.resolve(__dirname, 'update-probe.js');
  const nativeRequire = createRequire(file);
  const source = await fs.readFile(file, 'utf8'), version = '26.1117.31558';
  for (const [health, passes] of [
    [{ status: 'tabs-unverified', integrity: true, version }, true],
    [{ status: 'ready', integrity: false, version }, false],
    [{ status: 'tabs-unverified', integrity: true, version: '99.0.0' }, false],
  ]) {
    const module = { exports: {} }, commands = [];
    const env = {
      CODEX_TABS_PROBE_REPORT: path.join(folder, 'report.json'),
      CODEX_TABS_PROBE_EVIDENCE: JSON.stringify({ attempt: 'probe-test', helper: 'fixture', version }),
      CODEX_TABS_PROBE_HELPER: folder,
      CODEX_TABS_PROBE_VENDOR: folder,
      CODEX_TABS_PROBE_USER_DATA: folder,
    };
    const api = { provider: { context: { globalStorageUri: { fsPath: path.join(folder, 'storage') } } },
      updates: { check: async () => health },
      titles: { identities: new Map(), persist: async () => {} } };
    const vscode = { workspace: {}, window: { tabGroups: { all: [] } },
      extensions: { getExtension: id => id === 'openai.chatgpt'
        ? { extensionPath: folder, packageJSON: { version } }
        : { extensionPath: folder, activate: async () => api } },
      commands: { executeCommand: async name => { commands.push(name); throw new Error('first UI command reached'); } } };
    const context = vm.createContext({ module, process: { env }, setTimeout,
      require: name => name === 'vscode' ? vscode : nativeRequire(name) });
    api.listSessions = vm.runInContext('async () => []', context);
    vm.runInContext(source, context);
    await assert.rejects(module.exports.run(), passes ? /first UI command reached/ : /strictEqual|strictly equal/);
    const report = JSON.parse(await fs.readFile(env.CODEX_TABS_PROBE_REPORT, 'utf8'));
    assert.equal(report.checks.isolation === true, passes);
    assert.equal(report.success, false);
    assert.equal(report.finished, true);
    assert.deepEqual(commands, passes ? ['chatgpt.newCodexPanel'] : []);
  }
});

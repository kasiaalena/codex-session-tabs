'use strict';
require('../i18n').setLanguage('ru');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { makeTemp } = require('./temp');

async function runner(exportName, overrides = {}) {
  const file = path.resolve(__dirname, '../update-ui.js');
  const nativeRequire = createRequire(file);
  const module = { exports: {} };
  vm.runInNewContext(await fs.readFile(file, 'utf8'), {
    module, process, setTimeout, clearTimeout, Buffer, ...overrides.globals,
    require: name => name === 'vscode' ? {} : name === 'node:child_process' && overrides.spawn
      ? { spawn: overrides.spawn } : nativeRequire(name),
  });
  return module.exports[exportName];
}

test('only cancellation or timeout signals the isolated process, with escalation only before exit', async () => {
  for (const [stop, graceElapsed] of [['cancel', false], ['cancel', true], ['timeout', false], ['timeout', true]]) {
    const child = new EventEmitter();
    child.pid = 9876; child.exitCode = null; child.signalCode = null;
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    const signals = [], timers = new Map(), controller = new AbortController();
    child.kill = signal => signals.push([child.pid, signal]);
    const runChild = await runner('runChild', {
      globals: { process: { platform: 'darwin', kill: (...args) => signals.push(args) },
        setTimeout: (callback, delay) => { timers.set(delay, callback); return delay; },
        clearTimeout: delay => timers.delete(delay) },
      spawn: (_command, _args, options) => { assert.equal(options.detached, true); return child; },
    });
    const run = runChild('synthetic-child', [], { signal: controller.signal, timeout: 110000 });
    const rejected = assert.rejects(run, stop === 'cancel' ? /отменена/ : /превысила допустимое время/);
    assert.deepEqual(signals, []);
    if (stop === 'cancel') controller.abort();
    else timers.get(110000)();
    assert.deepEqual(signals, [[-9876, 'SIGTERM']]);
    assert.ok(timers.has(1500));
    const escalate = timers.get(1500);
    if (graceElapsed) escalate();
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await rejected;
    escalate(); // A pending callback also cannot signal after exit.
    assert.deepEqual(signals, graceElapsed ? [[-9876, 'SIGTERM'], [9876, 'SIGKILL']] : [[-9876, 'SIGTERM']]);
    assert.equal(timers.size, 0);
  }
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
    health = { status: 'ready', version: '26.1021.22027', integrity: true, message: 'Legacy adapter checked.' };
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
    const allProfiles = require('../compatibility.json').map(profile => profile.version === '26.1117.31558'
      ? { ...profile, managedInstallVerified: false, packageRestoreVerified: false } : profile);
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

async function commandFixture(t, initialHealth, {
  useInstaller = false, probe, profiles, remoteName, platform = 'darwin', arch = 'arm64',
} = {}) {
  const storage = await makeTemp('update-command-');
  t.after(() => fs.rm(storage, { recursive: true, force: true }));
  const source = path.resolve(__dirname, '../update-ui.js');
  const nativeRequire = createRequire(source), module = { exports: {} };
  const commands = new Map(), dialogs = [], processes = [], pipeline = [], deadlines = [];
  let health = initialHealth, latest = '27.0.0', installed = '26.1117.31558', preflight = 'original', busy = false;
  let healthChecks = 0;
  const disposable = () => ({ dispose() {} });
  const state = new Map([['codexExtensionsRoot', storage]]);
  let reply = () => undefined;
  const show = kind => async (...args) => { dialogs.push({ kind, args }); return reply(kind, args); };
  const vscode = { env: { appRoot: path.join(storage, 'Contents', 'Resources', 'app'), remoteName },
    StatusBarAlignment: { Right: 1 }, ExtensionMode: { Production: 1, Test: 3 },
    ProgressLocation: { Notification: 1 },
    Uri: { file: file => file },
    window: { createStatusBarItem: () => ({ show() {}, dispose() {} }),
      showInformationMessage: show('info'), showWarningMessage: show('warning'), showErrorMessage: show('error'),
      showQuickPick: show('pick'),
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
    process: { platform, arch, env: probe?.env || {}, kill: probe?.kill },
    require: name => name === 'vscode' ? vscode : name === 'node:child_process' ? { spawn: probe?.spawn || spawn }
      : name === 'node:fs/promises' && probe ? probe.fs
      : name === './compatibility.json' && profiles ? profiles
      : name === './update-core' ? { ...core, inspectInstalled: async () => { healthChecks++; return { ...health }; },
        readInstalledVersion: async () => { if (installed instanceof Error) throw installed; return installed; } } : nativeRequire(name),
  });
  const context = { extensionPath: path.resolve(__dirname, '..'),
    extensionMode: probe ? vscode.ExtensionMode.Test : vscode.ExtensionMode.Production, subscriptions: [],
    globalStorageUri: { fsPath: storage }, globalState: { get: key => state.get(key), update: async (key, value) => state.set(key, value) } };
  const api = module.exports.activateUpdates(context, { appendLine() {} }, () => busy);
  t.after(() => context.subscriptions.forEach(item => item.dispose()));
  for (const method of ['download', 'prepare', 'verifyCandidate', 'probe', 'install']) {
    if ((useInstaller && method === 'install') || (probe && method === 'probe')) continue;
    api.manager[method] = async () => { pipeline.push(method); assert.fail('A blocked or attachment-only command entered the package pipeline'); };
  }
  await api.check();
  return { api, storage, commands, dialogs, processes, pipeline, deadlines, get healthChecks() { return healthChecks; },
    setHealth: value => { health = value; },
    setInstalled: value => { installed = value; }, setBusy: value => { busy = value; },
    setLatest: value => { latest = value; }, setReply: value => { reply = value; },
    setPreflight: value => { preflight = value; } };
}

test('SSH skips automatic local health warnings while local missing Codex still warns', async t => {
  const { t: translate } = require('../i18n');
  const missing = { status: 'missing', message: translate('health.missing') };
  const remote = await commandFixture(t, missing, { remoteName: 'ssh-remote' });
  assert.equal((await remote.api.check()).status, 'remote');
  assert.deepEqual(remote.dialogs, []);
  const status = await remote.commands.get('codexSessionTabs.updateStatus')();
  assert.equal(status.status, 'remote');
  assert.deepEqual(remote.dialogs, [{ kind: 'info', args: [translate('update.macOnly')] }]);
  assert.equal(remote.healthChecks, 0);
  assert.deepEqual(remote.processes, []);
  assert.deepEqual(remote.pipeline, []);

  const local = await commandFixture(t, missing);
  assert.equal((await local.api.check()).status, 'missing');
  assert.ok(local.healthChecks > 0);
  assert.deepEqual(local.dialogs, [{ kind: 'warning', args: [missing.message] }]);
});

test('unsupported platforms and remote hosts refuse direct package commands before any operation', async t => {
  const { t: translate } = require('../i18n');
  const status = { status: 'missing', message: translate('health.missing') };
  for (const host of [
    { platform: 'linux' },
    { platform: 'win32' },
    { arch: 'x64' },
    { remoteName: 'ssh-remote' },
  ]) {
    const f = await commandFixture(t, status, host);
    for (const command of ['attach', 'checkUpdate', 'installVerified', 'restoreCodex']) {
      const result = await f.commands.get('codexSessionTabs.' + command)();
      assert.equal(result.status, 'error');
      assert.equal(result.message, translate('update.macOnly'));
    }
    assert.deepEqual(f.processes, []);
    assert.deepEqual(f.pipeline, []);
    await assert.rejects(fs.access(path.join(f.storage, 'update-operations', 'operation.lock')), { code: 'ENOENT' });
  }
});

test('an unsupported Marketplace version finishes even when its notice stays open', async t => {
  const { t: translate } = require('../i18n');
  const f = await commandFixture(t, { status: 'changed', version: '26.1021.22027', message: 'Drift' });
  const version = '27.0.0';
  const notice = translate('update.latestUnsupported', { version });
  let dismissNotice;
  const openNotice = new Promise(resolve => { dismissNotice = resolve; });
  f.setReply((kind, [message]) => kind === 'info' && message === notice ? openNotice : undefined);
  try {
    const result = await Promise.race([
      f.commands.get('codexSessionTabs.checkUpdate')(),
      new Promise(resolve => setImmediate(() => resolve('notification still open'))),
    ]);
    assert.equal(result?.status, 'unsupported');
    assert.equal(result.version, version);
    assert.ok(f.dialogs.some(dialog => dialog.kind === 'info' && dialog.args[0] === notice));
    assert.deepEqual(f.pipeline, []);
  } finally { dismissNotice(); }
});

test('palette and shield reject unknown Marketplace versions and older targets without entering the package pipeline', async t => {
  const { t: translate } = require('../i18n');
  const profiles = require('../compatibility.json').map(profile => profile.version === '26.1021.22027'
    ? profile : { ...profile, managedInstallVerified: false });
  const f = await commandFixture(t, { status: 'changed', version: '26.1021.22027', message: 'Drift' }, { profiles });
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

test('verified install lists only same or newer pinned profiles, marks reinstall, and delegates only the selection', async t => {
  const { t: translate } = require('../i18n');
  const profiles = require('../compatibility.json');
  const [older, installed, newer] = profiles;
  const withoutPin = { ...newer, vsixSha256: '' };
  const f = await commandFixture(t, { status: 'ready', version: installed.version }, {
    profiles: [older, installed, newer, withoutPin, { ...newer, managedInstallVerified: false },
      { ...newer, platform: 'linux-arm64' }, { ...newer, url: older.url }, { ...newer, url: 'https://example.invalid' }],
  });
  const install = f.commands.get('codexSessionTabs.installVerified');
  const calls = [];
  f.api.manager.run = async (version, signal, options) => {
    calls.push({ version, aborted: signal.aborted, expectedInstalled: options.expectedInstalled });
    return { status: 'verified', version };
  };
  f.setReply((kind, [items, settings]) => {
    if (kind !== 'pick') return;
    assert.deepEqual(Array.from(items, item => item.label), [newer.version, installed.version]);
    assert.equal(items[0].description, translate('action.install'));
    assert.equal(items[1].description, translate('update.verifiedInstallReinstall'));
    assert.ok(items.every(item => item.detail === translate('update.verifiedInstallOfficial')));
    assert.equal(settings.title, translate('update.chooseVerifiedInstall'));
    assert.equal(settings.placeHolder, translate('update.verifiedInstallCurrent', { installed: installed.version }));
    return items[1];
  });
  assert.equal((await install()).version, installed.version);
  assert.deepEqual(calls, [{ version: installed.version, aborted: false, expectedInstalled: installed.version }]);
  assert.deepEqual(f.processes, []);
  assert.deepEqual(f.pipeline, []);
});

test('verified install distinguishes confirmed absence from unknown or newer installed Codex', async t => {
  const { t: translate } = require('../i18n');
  const profiles = require('../compatibility.json');
  const f = await commandFixture(t, { status: 'missing' }, { profiles });
  const install = f.commands.get('codexSessionTabs.installVerified');
  f.setInstalled(null);
  f.setReply((kind, [items, settings]) => {
    if (kind !== 'pick') return;
    assert.deepEqual(Array.from(items, item => item.label), profiles.map(profile => profile.version).reverse());
    assert.equal(settings.placeHolder, translate('health.missing'));
  });
  assert.equal((await install()).status, 'cancelled');
  const pickCount = f.dialogs.filter(dialog => dialog.kind === 'pick').length;
  const error = translate('update.installedUnknown');
  f.setInstalled(new Error(error));
  assert.equal((await install()).message, error);
  f.setInstalled('27.0.0');
  assert.equal((await install()).status, 'unavailable');
  assert.equal(f.dialogs.at(-1).args[0], translate('update.verifiedInstallOlder', { installed: '27.0.0' }));
  assert.equal(f.dialogs.filter(dialog => dialog.kind === 'pick').length, pickCount);
  assert.deepEqual(f.processes, []);
  assert.deepEqual(f.pipeline, []);
});

test('verified install refuses a stale or unlisted selection before download', async t => {
  const { t: translate } = require('../i18n');
  const f = await commandFixture(t, { status: 'ready', version: '26.1117.31558' });
  const install = f.commands.get('codexSessionTabs.installVerified');
  f.setReply((kind) => kind === 'pick' ? { version: '26.1021.22027' } : undefined);
  assert.equal((await install()).status, 'cancelled');
  f.setReply((kind, [items]) => {
    if (kind !== 'pick') return;
    f.setInstalled('27.0.0');
    return items[0];
  });
  assert.equal((await install()).message, translate('update.verifiedInstallChanged'));
  f.setBusy(true);
  assert.equal((await install()).message, translate('update.waitForReplies'));
  assert.equal(f.dialogs.filter(dialog => dialog.kind === 'pick').length, 2);
  assert.deepEqual(f.processes, []);
  assert.deepEqual(f.pipeline, []);
});

test('verified install keeps package confirmation separate and rejects installed-version drift at each stage', async t => {
  const { t: translate } = require('../i18n');
  const installed = '26.1021.22027', replacement = '26.1117.31558', target = '26.1120.50957';
  const changedMessage = translate('update.verifiedInstallChanged');
  const original = 'synthetic vendor VSIX';
  const sha256 = value => createHash('sha256').update(value).digest('hex');
  const profile = { ...require('../compatibility.json').find(item => item.version === target),
    vsixSha256: sha256(original), packageRestoreVerified: false };
  const f = await commandFixture(t, { status: 'ready', version: installed }, { profiles: [profile] });
  f.setInstalled(installed);
  const install = f.commands.get('codexSessionTabs.installVerified');
  const manager = f.api.manager;
  const events = [];
  let afterProbe;
  manager.download = async (selected, file, signal) => {
    assert.equal(selected, profile);
    assert.equal(signal.aborted, false);
    events.push('download');
    await fs.writeFile(file, original);
  };
  manager.prepare = async (_file, job) => {
    events.push('prepare');
    const vsix = path.join(job, 'candidate.vsix');
    const vendor = path.join(job, 'vendor'), extensionsDir = path.join(job, 'extensions');
    await fs.mkdir(vendor);
    await fs.mkdir(extensionsDir);
    await fs.writeFile(vsix, 'prepared');
    return { version: target, vsix, vendor, extensionsDir, sha256: sha256('prepared') };
  };
  manager.verifyCandidate = async () => { events.push('verify'); };
  manager.probe = async (_candidate, _job, evidence) => {
    events.push('probe');
    afterProbe?.();
    const checks = Object.fromEntries(['isolation', 'nativeTabs', 'titles', 'completion', 'acknowledgement',
      'nativeNewChat', 'interface', 'language'].map(key => [key, true]));
    return { ...evidence, success: true, checks };
  };
  f.setReply((kind, [items, options, action]) => {
    if (kind === 'pick') { events.push('pick'); return items[0]; }
    if (options?.modal) { events.push('confirmation'); assert.equal(action, translate('action.install')); }
  });
  assert.equal((await install()).status, 'verified');
  const order = ['pick', 'download', 'prepare', 'verify', 'probe', 'verify', 'confirmation'];
  assert.deepEqual(events, order);
  events.length = 0;
  const locked = manager.locked.bind(manager);
  manager.locked = action => locked(() => {
    f.setInstalled(replacement);
    return action();
  });
  assert.equal((await install()).message, changedMessage);
  assert.deepEqual(events, ['pick'], 'A change inside the lock prevents download');
  manager.locked = locked;

  events.length = 0;
  f.setInstalled(null);
  afterProbe = () => f.setInstalled(replacement);
  assert.equal((await install()).message, changedMessage);
  assert.deepEqual(events, order.slice(0, -1), 'A new installation after confirmed absence prevents confirmation');
  afterProbe = undefined;

  events.length = 0;
  f.setInstalled(installed);
  f.setReply((kind, [items, options, action]) => {
    if (kind === 'pick') { events.push('pick'); return items[0]; }
    if (options?.modal) { events.push('confirmation'); f.setInstalled(replacement); return action; }
  });
  assert.equal((await install()).message, changedMessage);
  assert.deepEqual(events, order, 'An installed version still older than the target also requires a fresh choice');

  events.length = 0;
  f.setInstalled(installed);
  f.setReply((kind, [items, options, action]) => {
    if (kind === 'pick') { events.push('pick'); return items[0]; }
    if (options?.modal) { events.push('confirmation'); return action; }
  });
  manager.install = async (file, version) => {
    assert.equal(version, target);
    assert.equal(await fs.readFile(file, 'utf8'), 'prepared');
    events.push('install');
  };
  assert.equal((await install()).status, 'installed');
  assert.deepEqual(events, [...order, 'install']);
  assert.deepEqual(f.processes, []);
  assert.deepEqual(f.pipeline, []);
});

test('the setup reminder saves the version it displayed without looking up latest or installing or reloading', async t => {
  const { t: translate } = require('../i18n');
  const version = '26.1021.22027';
  const f = await commandFixture(t, { status: 'changed', version, message: 'Previous state' });
  const label = translate('action.setup');
  const calls = [];
  f.api.manager.run = async (expected, signal, options) => {
    calls.push({ version: expected, aborted: signal.aborted, saveOnly: options?.saveOnly });
    return { status: 'recovery-saved', version: expected };
  };
  f.setReply((kind, args) => kind === 'info' && args.includes(label) ? label : undefined);
  f.setHealth({ status: 'ready', version, integrity: true, message: 'Ready to protect' });
  f.setLatest('27.0.0');
  await f.api.check();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [{ version, aborted: false, saveOnly: true }]);
  assert.deepEqual(f.processes, []);
  assert.deepEqual(f.pipeline, []);
  assert.ok(f.dialogs.some(({ kind, args }) => kind === 'info' && args.length === 1
    && args[0] === translate('update.setupSaved', { version })));
});

test('the shield can set up protection after dismissing the reminder and honours integrity and both gates', async t => {
  const { t: translate } = require('../i18n');
  const version = '26.1021.22027';
  const label = translate('action.setup');
  const profiles = require('../compatibility.json').map(profile => {
    if (profile.version === '26.1120.50957') return { ...profile, packageRestoreVerified: false };
    if (profile.version === '26.1117.31558') return { ...profile, managedInstallVerified: false };
    return profile;
  });
  const f = await commandFixture(t, { status: 'ready', version, integrity: true, message: 'Dismiss setup reminder' }, { profiles });
  const shield = f.commands.get('codexSessionTabs.updateStatus');
  const calls = [];
  f.api.manager.run = async (expected, _signal, options) => {
    calls.push({ version: expected, saveOnly: options?.saveOnly });
    return { status: 'recovery-saved', version: expected };
  };
  for (const state of [
    { status: 'ready', version, integrity: false },
    { status: 'tabs-unverified', version: '26.1120.50957', integrity: true },
    { status: 'tabs-unverified', version: '26.1117.31558', integrity: true },
    { status: 'tabs-unverified', version, integrity: true },
  ]) {
    f.setHealth({ ...state, message: 'Shield state' });
    await shield();
    assert.equal(f.dialogs.at(-1).args.includes(label), state.integrity && state.version === version);
  }
  f.setReply((_kind, args) => args.includes(label) ? label : undefined);
  await shield();
  assert.deepEqual(calls, [{ version, saveOnly: true }]);
  assert.deepEqual(f.processes, []);
  assert.deepEqual(f.pipeline, []);
  f.api.manager.recovery = async () => ({ version });
  await shield();
  assert.equal(f.dialogs.at(-1).args.includes(label), false);
  assert.equal(f.dialogs.at(-1).args.includes(translate('action.restore')), true);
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
  const f = await commandFixture(t, { status: 'tabs-unverified', version, integrity: true, message: 'Preview' }, { useInstaller: true });
  const registry = path.join(f.storage, 'extensions.json');
  for (const metadata of [undefined, { pinned: false }]) {
    await fs.writeFile(registry, JSON.stringify([{ identifier: { id: 'openai.chatgpt' },
      version, relativeLocation: 'vendor', metadata }]));
    await f.api.manager.install(path.join(f.storage, 'checked.vsix'), version);
    assert.equal((await f.api.check()).status, 'reload-required');
    assert.equal((await f.commands.get('codexSessionTabs.installVerified')()).status, 'error');
  }
  assert.ok(!f.dialogs.some(dialog => dialog.kind === 'pick'));
  assert.deepEqual(f.pipeline, Array(2).fill('workbench.extensions.installExtension'));
});

async function probePathFixture(t, parentBytes, { setupError, cleanupError, manualExit = false } = {}) {
  // Match the protected lab parent's byte length without embedding a local user path.
  const parent = path.join(path.parse(process.cwd()).root, 'p').padEnd(parentBytes, 'p');
  assert.equal(Buffer.byteLength(parent), parentBytes);
  const profiles = new Set([path.join(parent, 'untouched')]);
  const removed = [], launches = [], directories = [], signals = [];
  const { promise: started, resolve: didStart } = Promise.withResolvers();
  let report, reportReads = 0;
  const probeFs = {
    ...fs,
    mkdir: async folder => {
      directories.push(folder);
      if (setupError && folder.endsWith(path.sep + 'User')) throw setupError;
    },
    mkdtemp: async name => {
      const directory = name + '123456';
      profiles.add(directory);
      return directory;
    },
    writeFile: async () => {},
    readdir: async () => ['Code'],
    readFile: async (...args) => {
      reportReads++;
      return manualExit && report !== undefined ? report : fs.readFile(...args);
    },
    rm: async (folder, options) => {
      assert.equal(options.recursive, true);
      assert.equal(options.force, true);
      removed.push(folder);
      if (cleanupError) throw cleanupError;
      assert.equal(profiles.delete(folder), true);
    },
  };
  const f = await commandFixture(t, { status: 'adapter-missing', version: '26.1120.50957' }, { probe: {
    env: { CODEX_TABS_LAB_PROFILES: parent }, fs: probeFs, kill: (...args) => signals.push(args),
    spawn: (binary, args, { env }) => {
      launches.push({ binary, args, env });
      const child = new EventEmitter();
      child.pid = 9876;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      if (manualExit) didStart(child);
      else queueMicrotask(() => child.emit('error'));
      return child;
    },
  } });
  const candidate = { vendor: path.join(f.storage, 'candidate'), extensionsDir: path.join(f.storage, 'extensions') };
  const evidence = { attempt: 'probe-path-test', helper: 'test-build', version: '26.1120.50957' };
  return { parent, profiles, removed, launches, directories, started, evidence, signals, deadlines: f.deadlines,
    get reportReads() { return reportReads; }, setReport: value => { report = value; },
    run: signal => f.api.manager.probe(candidate, f.storage, evidence, signal) };
}

test('the 76-byte lab parent reaches Code with a 99-byte socket and an isolated profile', async t => {
  const { t: translate } = require('../i18n');
  const f = await probePathFixture(t, 76);
  await assert.rejects(f.run(), { message: translate('update.launchFailed') });
  assert.equal(f.launches.length, 1);
  const { binary, args, env } = f.launches[0];
  const run = path.join(f.parent, 'q123456');
  assert.equal(path.basename(binary), 'Code');
  assert.ok(args.includes('--user-data-dir=' + run));
  assert.deepEqual(Array.from(args).filter(arg => arg.startsWith('--shared-data-dir=')),
    ['--shared-data-dir=' + path.join(run, 'shared')]);
  assert.equal(Buffer.byteLength(path.join(run, '1.14-main.sock')), 99);
  assert.equal(env.CODEX_TABS_PROBE_USER_DATA, run);
  assert.equal(env.CODEX_HOME, path.join(run, 'c'));
  assert.deepEqual(f.removed, [run]);
  assert.deepEqual([...f.profiles], [path.join(f.parent, 'untouched')]);
});

test('overlong probe paths and early setup errors trigger cleanup without masking the primary failure', async t => {
  const { t: translate } = require('../i18n');
  const long = await probePathFixture(t, 78);
  await assert.rejects(long.run(), { message: translate('update.longPath') });
  assert.deepEqual(long.launches, []);
  assert.deepEqual(long.directories, [long.parent]);
  assert.deepEqual(long.removed, [path.join(long.parent, 'q123456')]);
  assert.deepEqual([...long.profiles], [path.join(long.parent, 'untouched')]);

  const setupError = new Error('test profile setup failed');
  const cleanupError = new Error('test profile cleanup failed');
  const failed = await probePathFixture(t, 76, { setupError, cleanupError });
  await assert.rejects(failed.run(), error => error === setupError);
  assert.deepEqual(failed.launches, []);
  assert.deepEqual(failed.removed, [path.join(failed.parent, 'q123456')]);
});

test('the isolated probe waits for process exit and requires a complete current report', async t => {
  const { t: translate } = require('../i18n');
  for (const [mode, code, signal, errorKey] of [
    ['valid', 0, null],
    ['valid', 1, null, 'update.checkFailed'],
    ['valid', null, 'SIGTERM', 'update.checkFailed'],
    ['missing', 0, null, 'update.probeFailed'],
    ['malformed', 0, null, 'update.probeFailed'],
    ['partial', 0, null, 'update.probeFailed'],
    ['stale-attempt', 0, null, 'update.probeFailed'],
    ['stale-build', 0, null, 'update.probeFailed'],
    ['stale-version', 0, null, 'update.probeFailed'],
  ]) {
    const f = await probePathFixture(t, 76, { manualExit: true });
    const testReport = { ...f.evidence, finished: true, success: true };
    if (mode === 'partial') testReport.finished = false;
    if (mode === 'stale-attempt') testReport.attempt = 'old-attempt';
    if (mode === 'stale-build') testReport.helper = 'old-build';
    if (mode === 'stale-version') testReport.version = '26.1117.31558';
    const run = f.run();
    const rejected = errorKey && assert.rejects(run, { message: translate(errorKey) });
    const child = await f.started;
    if (mode !== 'missing') f.setReport(mode === 'malformed' ? '{broken' : JSON.stringify(testReport));
    assert.ok(f.launches[0].args.some(arg => arg.endsWith('/test/update-probe.js')));
    assert.deepEqual(f.deadlines, [110000], 'The deadline stays armed and there is no report polling');
    assert.equal(f.reportReads, 0, 'Publishing a report alone cannot end the process');
    assert.deepEqual(f.removed, []);
    child.emit('exit', code, signal);
    if (errorKey) await rejected;
    else assert.deepEqual(JSON.parse(JSON.stringify(await run)), testReport);
    assert.equal(f.reportReads, 1);
    assert.deepEqual(f.signals, []);
    assert.deepEqual(f.removed, [path.join(f.parent, 'q123456')]);
  }
});

test('cancelling after a final probe report still prevents acceptance', async t => {
  const { t: translate } = require('../i18n');
  const f = await probePathFixture(t, 76, { manualExit: true });
  const controller = new AbortController();
  const rejected = assert.rejects(f.run(controller.signal), { message: translate('update.cancelled') });
  const child = await f.started;
  f.setReport(JSON.stringify({ ...f.evidence, finished: true, success: true }));
  controller.abort();
  child.emit('exit', 0, null);
  await rejected;
  assert.deepEqual(f.signals, [[-9876, 'SIGTERM']]);
  assert.deepEqual(f.removed, [path.join(f.parent, 'q123456')]);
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

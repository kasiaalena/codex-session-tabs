'use strict';
require('../i18n').setLanguage('ru');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');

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
        assert.equal(message('synthetic', restoring, { preview: true, runtimeVerified: false }), `${base} ${translate('update.previewPending')}`);
        assert.equal(message('synthetic', restoring, { preview: true, runtimeVerified: true }), `${base} ${translate('update.previewNotice')}`);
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
  const profiles = require('../compatibility.json').map(profile => ({ ...profile, runtimeVerified: true }));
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
    assert.match(bar.tooltip, /Пробная совместимость/);
    await api.check(); assert.equal(shown.length, 1);
    health = { status: 'changed', version: '26.1117.31558', message: 'Changed adapter.' };
    assert.equal((await api.check()).status, 'changed'); await api.check(); assert.equal(shown.length, 2);
    health = { status: 'ready', version: '26.1021.22027', message: 'Legacy adapter checked.' };
    assert.equal((await api.check()).status, 'ready'); assert.equal(bar.tooltip, 'Legacy adapter checked.');
    await api.check(); assert.equal(shown.length, 3);
    assert.deepEqual(errors, []);
  } finally { for (const subscription of context.subscriptions) subscription.dispose(); }
});

for (const language of ['en', 'ru']) {
  test(`verified-file pending status is informational without Restore in automatic and manual UI (${language})`, async t => {
    const { setLanguage } = require('../i18n'); setLanguage(language);
    const file = path.resolve(__dirname, '../update-ui.js');
    const nativeRequire = createRequire(file), module = { exports: {} }, commands = new Map(), shown = [], calls = [];
    const allProfiles = require('../compatibility.json');
    let health = { status: 'runtime-unverified', version: '26.1117.31558', message: 'Exact-file candidate requires isolated verification.' };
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
          constructor(options) { assert.ok(options.profiles.every(profile => profile.runtimeVerified !== false)); }
          async recovery() { calls.push('recovery'); }
          async run() { calls.push('run'); }
          async restore() { calls.push('restore'); }
        },
        inspectInstalled: async (_folder, profiles) => { assert.ok(profiles.some(profile => profile.runtimeVerified === false)); return { ...health }; },
      } : nativeRequire(name) });
    const context = { extensionPath: path.resolve(__dirname, '..'), extensionMode: 1, globalState: { get: () => '/synthetic', update: async () => {} }, globalStorageUri: { fsPath: '/synthetic/storage' }, subscriptions: [] };
    const api = module.exports.activateUpdates(context, { appendLine() {} }, () => false);
    t.after(() => { for (const subscription of context.subscriptions) subscription.dispose(); setLanguage('ru'); });
    await api.check(); await commands.get('codexSessionTabs.updateStatus')();
    assert.ok(shown.length >= 2);
    assert.ok(shown.every(message => message.kind === 'info' && message.args.length === 1), 'Pending automatic/manual messages never offer Restore or Check/update');
    assert.match(bar.text, /\$\(info\)/); assert.doesNotMatch(bar.text, /warning/);
    assert.deepEqual(calls, []);
    health = { status: 'changed', version: health.version, message: 'Changed files' };
    await api.check(); assert.equal(shown.at(-1).kind, 'warning'); assert.ok(shown.at(-1).args.length > 1);
    await commands.get('codexSessionTabs.updateStatus')(); assert.equal(shown.at(-1).kind, 'warning');
    health = { status: 'unsupported', version: 'unknown', message: 'Unknown version' };
    await api.check(); assert.equal(shown.at(-1).kind, 'warning');
    assert.deepEqual(calls, []);
  });
}

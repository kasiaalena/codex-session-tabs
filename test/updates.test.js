'use strict';
require('../i18n').setLanguage('ru');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { UpdateManager, helperHash, inspectInstalled, downloadOfficial, readInstalledVersion } = require('../update-core');

const { makeTemp } = require('./temp');
const sha = value => createHash('sha256').update(value).digest('hex');
const required = ['isolation', 'nativeTabs', 'titles', 'completion', 'acknowledgement', 'nativeNewChat', 'interface', 'language'];

async function fixture(t) {
  const root = await makeTemp('up-unit-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const helper = path.join(root, 'helper');
  for (const name of ['package.json', 'extension.js', 'sessions.js', 'titles.js', 'badges.js',
    'i18n.js', 'ui-language.js', 'translations/en.json', 'translations/ru.json', 'package.nls.json', 'package.nls.ru.json',
    'native-bridge.cjs', 'update-core.js', 'update-ui.js', 'compatibility.json',
    'scripts/native_adapter.py', 'scripts/renderer_adapter.py', 'scripts/update_package.py', 'scripts/read_history.py', 'test/update-probe.js']) {
    const file = path.join(helper, name); await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'fixture');
  }
  const profile = { version: '1.0.0', platform: 'darwin-arm64', tabsVerified: true, managedInstallVerified: true, packageRestoreVerified: true, vsixSha256: sha('official bytes') };
  const installs = [];
  const approvals = new Map();
  let busy = false, consent = true;
  const manager = new UpdateManager({ storage: path.join(root, 'storage'), helper, profiles: [profile],
    download: async (_profile, file) => fs.writeFile(file, 'official bytes'),
    prepare: async (_original, job) => {
      const file = path.join(job, 'patched.vsix'); await fs.writeFile(file, 'tested patched bytes');
      const extensionsDir = path.join(job, 'extensions');
      const vendor = path.join(extensionsDir, 'openai.chatgpt');
      await fs.mkdir(vendor, { recursive: true });
      return { vsix: file, vendor, extensionsDir, version: profile.version, sha256: sha('tested patched bytes') };
    },
    verifyCandidate: async () => {},
    probe: async (_candidate, _job, evidence) => ({ ...evidence, version: profile.version,
      success: true, checks: Object.fromEntries(required.map(key => [key, true])) }),
    confirmInstall: async () => consent,
    getInstalledVersion: async () => null,
    recoveryApproval: { get: key => approvals.get(key), save: approval => approvals.set(approval.helper, approval) },
    install: async (file, version) => { installs.push({ bytes: await fs.readFile(file, 'utf8'), version }); },
    isBusy: () => busy,
  });
  const receipt = manager.receiptFile(await helperHash(helper));
  return { root, helper, profile, manager, receipt, approvals, installs, setBusy: value => { busy = value; }, setConsent: value => { consent = value; } };
}

test('only complete fresh evidence permits installation, and a verified recovery remains usable', async t => {
  const f = await fixture(t);
  assert.equal((await f.manager.run('1.0.0')).status, 'installed');
  assert.equal(f.installs.length, 1);
  assert.equal((await f.manager.recovery()).version, '1.0.0');
  await f.manager.restore();
  assert.equal(f.installs.length, 2);
  assert.deepEqual(await fs.readdir(f.manager.operations), []);
});

test('protection saves the exact installed version without installation and keeps an earlier verified recovery', async t => {
  const f = await fixture(t);
  let installed = f.profile.version;
  f.manager.getInstalledVersion = async () => installed;
  f.manager.confirmInstall = async () => assert.fail('Saving protection must not request installation consent');
  assert.deepEqual(await f.manager.run(installed, undefined, { saveOnly: true }), { status: 'recovery-saved', version: installed });
  const saved = await f.manager.recovery();
  const receipt = await fs.readFile(f.receipt);
  const approval = f.approvals.get(saved.helper);
  assert.match(approval.receiptId, /^[a-f0-9-]{36}$/);
  assert.equal(approval.receiptId, JSON.parse(receipt).receiptId);
  assert.deepEqual(approval, { version: saved.version, sha256: saved.sha256, helper: saved.helper, receiptId: approval.receiptId });
  assert.deepEqual(f.installs, []);

  installed = '2.0.0';
  f.manager.profiles.push({ ...f.profile, version: installed });
  f.manager.download = async () => assert.fail('An earlier verified recovery must be kept');
  assert.deepEqual(await f.manager.run(installed, undefined, { saveOnly: true }), { status: 'recovery-kept', version: '1.0.0' });
  assert.deepEqual(await fs.readFile(f.receipt), receipt);
  assert.deepEqual(await f.manager.recovery(), saved);
  assert.deepEqual(f.approvals.get(saved.helper), approval);
});

test('protection refuses unsupported, changed, busy or cancelled state before writing its receipt', async t => {
  const f = await fixture(t);
  const firstDownload = f.manager.download;
  const prepare = () => f.manager.run(f.profile.version, undefined, { saveOnly: true });
  f.manager.download = async () => assert.fail('Protection began with invalid state');
  f.manager.getInstalledVersion = async () => f.profile.version;
  f.profile.managedInstallVerified = false;
  await assert.rejects(prepare(), /Встроенная установка/);
  f.profile.managedInstallVerified = true;
  f.profile.packageRestoreVerified = false;
  await assert.rejects(prepare(), /Сохранение резервной копии недоступно/);
  f.profile.packageRestoreVerified = true;
  f.manager.getInstalledVersion = async () => '0.9.0';
  await assert.rejects(prepare(), /Установленная версия Codex изменилась/);
  f.manager.getInstalledVersion = async () => f.profile.version;
  f.setBusy(true);
  await assert.rejects(prepare(), /Дождись завершения/);
  f.setBusy(false);
  const earlyAbort = new AbortController();
  earlyAbort.abort();
  await assert.rejects(f.manager.run(f.profile.version, earlyAbort.signal, { saveOnly: true }), { name: 'AbortError' });
  f.manager.download = firstDownload;

  const cached = path.join(f.manager.storage, `${sha('tested patched bytes')}.vsix`);
  const open = fs.open;
  for (const kind of ['version', 'build', 'busy', 'cancel']) {
    let reachedCopy = false;
    const abort = new AbortController();
    fs.open = async (file, flags, ...args) => {
      if (file === cached && typeof flags === 'number' && !reachedCopy) {
        reachedCopy = true;
        if (kind === 'version') f.manager.getInstalledVersion = async () => '2.0.0';
        if (kind === 'build') await fs.writeFile(path.join(f.helper, 'update-core.js'), 'changed');
        if (kind === 'busy') f.setBusy(true);
        if (kind === 'cancel') abort.abort();
      }
      return open(file, flags, ...args);
    };
    try { await assert.rejects(f.manager.run(f.profile.version, abort.signal, { saveOnly: true })); }
    finally { fs.open = open; }
    assert.equal(reachedCopy, true, kind);
    await assert.rejects(fs.access(f.receipt), { code: 'ENOENT' });
    assert.equal(f.approvals.size, 0);
    assert.deepEqual(f.installs, []);
    f.manager.getInstalledVersion = async () => f.profile.version;
    f.setBusy(false);
    await fs.writeFile(path.join(f.helper, 'update-core.js'), 'fixture');
    await fs.unlink(cached);
  }
});

test('protection publishes its receipt last and a cancelled attempt cannot use a stale matching approval or receipt', async t => {
  const f = await fixture(t);
  f.manager.getInstalledVersion = async () => f.profile.version;
  const build = await helperHash(f.helper);
  const stale = { version: f.profile.version, sha256: sha('tested patched bytes'), helper: build };
  for (const orphan of ['approval', 'receipt']) {
    await fs.mkdir(f.manager.storage, { recursive: true });
    f.approvals.clear();
    if (orphan === 'approval') f.approvals.set(build, stale);
    else await fs.writeFile(f.receipt, JSON.stringify(stale));
    const abort = new AbortController();
    f.manager.recoveryApproval.save = async record => {
      f.approvals.set(record.helper, record);
      assert.equal(await f.manager.recovery(), undefined, 'Neither side of an earlier attempt may activate a new recovery');
      abort.abort();
    };
    await assert.rejects(f.manager.run(f.profile.version, abort.signal, { saveOnly: true }), { name: 'AbortError' });
    assert.equal(await f.manager.recovery(), undefined);
    if (orphan === 'approval') await assert.rejects(fs.access(f.receipt), { code: 'ENOENT' });
    else assert.deepEqual(JSON.parse(await fs.readFile(f.receipt, 'utf8')), stale);
  }
  assert.deepEqual(f.installs, []);
});

test('protection requires exact approval and verifies the published recovery on readback', async t => {
  const f = await fixture(t);
  f.manager.getInstalledVersion = async () => f.profile.version;
  f.manager.recoveryApproval.save = async record => f.approvals.set(record.helper, { ...record, sha256: '0'.repeat(64) });
  await assert.rejects(f.manager.run(f.profile.version, undefined, { saveOnly: true }), /Не удалось подтвердить сохранённую копию/);
  await assert.rejects(fs.access(f.receipt), { code: 'ENOENT' });
  assert.equal(await f.manager.recovery(), undefined);
  f.manager.recoveryApproval.save = async record => f.approvals.set(record.helper, record);
  const rename = fs.rename;
  try {
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (to === f.receipt) f.approvals.clear();
    };
    await assert.rejects(f.manager.run(f.profile.version, undefined, { saveOnly: true }), /Не удалось подтвердить сохранённую копию/);
  } finally { fs.rename = rename; }
  await assert.rejects(fs.access(f.receipt), { code: 'ENOENT' });
  try {
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (to === f.receipt) f.setBusy(true);
    };
    await assert.rejects(f.manager.run(f.profile.version, undefined, { saveOnly: true }), /Дождись завершения/);
  } finally { fs.rename = rename; }
  await assert.rejects(fs.access(f.receipt), { code: 'ENOENT' });
  assert.equal(await f.manager.recovery(), undefined);
  assert.deepEqual(f.installs, []);
});

test('unknown version and tampered download never reach candidate execution', async t => {
  const f = await fixture(t);
  f.manager.prepare = async () => assert.fail('Unapproved bytes were executed');
  await assert.rejects(f.manager.run('99.0.0'), /нет проверенного адаптера/);
  f.manager.download = async (_profile, file) => fs.writeFile(file, 'tampered');
  await assert.rejects(f.manager.run('1.0.0'), /контрольная сумма/);
  assert.equal(f.installs.length, 0);
});

test('legacy or malformed gates grant no permission and managed install does not grant package restoration', async t => {
  const f = await fixture(t);
  delete f.profile.managedInstallVerified;
  f.profile.runtimeVerified = true;
  f.profile.attachVerified = true;
  await assert.rejects(f.manager.run(f.profile.version), /Встроенная установка/);
  f.profile.managedInstallVerified = 'true';
  await assert.rejects(f.manager.run(f.profile.version), /Встроенная установка/);
  f.profile.managedInstallVerified = true;
  f.profile.tabsVerified = false;
  f.profile.packageRestoreVerified = false;
  assert.equal((await f.manager.run(f.profile.version)).status, 'installed');
  assert.equal(f.installs.length, 1);
  assert.equal(await f.manager.recovery(), undefined);
  await assert.rejects(f.manager.restore(), /резервной версии нет/);
});

test('a newer, unknown or unconfirmed installed version blocks managed download, and post-confirmation drift blocks install', async t => {
  const f = await fixture(t);
  const unexpected = async () => assert.fail('A blocked version reached the managed pipeline');
  const originalDownload = f.manager.download;
  f.manager.download = unexpected;
  for (const installed of ['1.10.0', '27.0.0']) {
    f.manager.getInstalledVersion = async () => installed;
    await assert.rejects(f.manager.run('1.0.0'), /старше установленной/);
  }
  f.manager.getInstalledVersion = async () => '1.0.0-preview';
  await assert.rejects(f.manager.run('1.0.0'), /подтвердить установленную версию/);
  f.manager.download = originalDownload;
  f.manager.getInstalledVersion = async () => '1.0.0';
  f.manager.confirmInstall = async () => {
    f.manager.getInstalledVersion = async () => '2.0.0';
    return true;
  };
  await assert.rejects(f.manager.run('1.0.0'), /старше установленной/);
  assert.equal(f.installs.length, 0);
});

test('saved-package restore is independent of managed installation and confirms the exact downgrade', async t => {
  const f = await fixture(t);
  await f.manager.run('1.0.0');
  f.profile.managedInstallVerified = false;
  f.profile.attachVerified = false;
  f.profile.tabsVerified = false;
  f.manager.getInstalledVersion = async () => '1.10.0';
  f.manager.confirmInstall = async (...args) => {
    assert.deepEqual(args, ['1.0.0', true, '1.10.0']);
    return false;
  };
  assert.equal((await f.manager.restore()).status, 'cancelled');
  assert.equal(f.installs.length, 1);
  f.manager.confirmInstall = async (...args) => {
    assert.deepEqual(args, ['1.0.0', true, '1.10.0']);
    return true;
  };
  assert.equal((await f.manager.restore()).status, 'restored');
  assert.equal(f.installs.length, 2);
  f.manager.confirmInstall = async () => {
    await fs.writeFile(f.receipt, JSON.stringify({ helper: 'old build' }));
    return true;
  };
  await assert.rejects(f.manager.restore(), /отложено/);
  assert.equal(f.installs.length, 2);
});

test('a stale or ambiguous official registry fails closed instead of making an installed downgrade eligible', async t => {
  const folder = await makeTemp('real-version-');
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const vendor = path.join(folder, 'vendor');
  const helper = path.join(folder, 'tabs');
  const registry = path.join(folder, 'extensions.json');
  await fs.mkdir(vendor);
  await fs.mkdir(helper);
  await fs.writeFile(path.join(helper, 'package.json'), JSON.stringify({ publisher: 'example', name: 'tabs', version: '0.4.4' }));
  await fs.writeFile(path.join(vendor, 'package.json'), JSON.stringify({ publisher: 'openai', name: 'chatgpt', version: '26.1117.31558' }));
  const entry = { identifier: { id: 'openai.chatgpt' }, version: '26.1117.31558', relativeLocation: 'vendor' };
  const helperEntry = { identifier: { id: 'example.tabs' }, version: '0.4.4', relativeLocation: 'tabs' };
  await fs.writeFile(registry, JSON.stringify([entry]));
  assert.equal(await readInstalledVersion(vendor), entry.version);
  await assert.rejects(readInstalledVersion(undefined, helper), /подтвердить установленную версию/);
  await assert.rejects(readInstalledVersion(undefined), /подтвердить установленную версию/);
  await fs.writeFile(registry, JSON.stringify([entry, entry]));
  await assert.rejects(readInstalledVersion(vendor), /подтвердить установленную версию/);
  await fs.writeFile(registry, JSON.stringify([{ ...entry, version: '27.0.0' }]));
  await assert.rejects(readInstalledVersion(vendor), /подтвердить установленную версию/);
  await fs.writeFile(registry, JSON.stringify([helperEntry]));
  assert.equal(await readInstalledVersion(undefined, helper), null, 'Fresh install needs the registered helper to prove absence');
  await fs.writeFile(registry, '[]');
  await assert.rejects(readInstalledVersion(undefined, helper), /подтвердить установленную версию/);
});

test('a self-consistent receipt and package pair cannot replace independent recovery approval', async t => {
  const f = await fixture(t);
  await f.manager.run('1.0.0');
  const expected = await f.manager.recovery();
  const forged = Buffer.from('different candidate');
  await fs.writeFile(path.join(f.manager.storage, `${sha(forged)}.vsix`), forged);
  const forgeReceipt = () => fs.writeFile(f.receipt, JSON.stringify({ ...expected, sha256: sha(forged) }));
  f.manager.confirmInstall = async () => { await forgeReceipt(); return true; };
  await assert.rejects(f.manager.restore(), /отложено/);
  assert.equal(await f.manager.recovery(), undefined);
  await assert.rejects(f.manager.restore(), /резервной версии нет/);
  assert.equal(f.installs.length, 1);
});

test('restore consumes only the approved private copy when the cache is substituted after staging', async t => {
  const f = await fixture(t);
  await f.manager.run('1.0.0');
  const saved = await f.manager.recovery();
  let versionReads = 0;
  f.manager.getInstalledVersion = async () => {
    if (++versionReads === 2) await fs.writeFile(saved.file, 'substituted at install boundary');
    return '1.0.0';
  };
  f.manager.install = async file => {
    const job = path.dirname(file);
    assert.equal(path.dirname(job), f.manager.operations);
    assert.equal((await fs.stat(job)).mode & 0o777, 0o700);
    assert.equal(await fs.readFile(file, 'utf8'), 'tested patched bytes');
  };
  assert.equal((await f.manager.restore()).status, 'restored');
  assert.equal(await f.manager.recovery(), undefined);
  assert.deepEqual(await fs.readdir(f.manager.operations), []);
});

test('restore rejects links instead of copying from a mutable linked cache', async t => {
  const f = await fixture(t);
  await f.manager.run('1.0.0');
  const saved = await f.manager.recovery();
  const exactCopy = path.join(f.root, 'copy.vsix');
  await fs.writeFile(exactCopy, await fs.readFile(saved.file));
  f.manager.confirmInstall = async () => {
    await fs.unlink(saved.file);
    await fs.symlink(exactCopy, saved.file);
    return true;
  };
  await assert.rejects(f.manager.restore(), /отложено/);
  assert.equal(f.installs.length, 1);
  assert.equal(await f.manager.recovery(), undefined);
  assert.deepEqual(await fs.readdir(f.manager.operations), []);
});

test('the final version and busy checks happen after the package validation reads in both workflows', async t => {
  const f = await fixture(t);
  await f.manager.run('1.0.0');
  let installed = '1.0.0', armed = false, written = false;
  f.manager.getInstalledVersion = async () => installed;
  f.manager.confirmInstall = async () => { armed = true; return true; };
  const open = fs.open;
  fs.open = async (file, flags, ...args) => {
    if (armed && typeof flags === 'number' && path.dirname(path.dirname(file)) === f.manager.operations
      && ['patched.vsix', 'recovery.vsix'].includes(path.basename(file))) {
      written = true;
      installed = '2.0.0';
      f.setBusy(true);
    }
    return open(file, flags, ...args);
  };
  try {
    await assert.rejects(f.manager.run('1.0.0'), /старше установленной/);
    assert.equal(written, true);
    armed = written = false;
    installed = '1.0.0';
    f.setBusy(false);
    await assert.rejects(f.manager.restore(), /отложено/);
    assert.equal(written, true);
    assert.equal(f.installs.length, 1);
  } finally { fs.open = open; }
  assert.deepEqual(await fs.readdir(f.manager.operations), []);
});

test('the updater refuses an escaped or symlinked path before its probe', async t => {
  const f = await fixture(t);
  const prepare = f.manager.prepare;
  f.manager.prepare = async (_original, job, ...args) => {
    const candidate = await prepare(_original, job, ...args);
    const outside = path.join(f.root, 'untrusted.vsix');
    await fs.writeFile(outside, 'tested patched bytes');
    await fs.unlink(candidate.vsix);
    await fs.symlink(outside, candidate.vsix);
    return candidate;
  };
  f.manager.probe = async () => assert.fail('An escaped candidate was launched');
  await assert.rejects(f.manager.run('1.0.0'), /закрытую папку/);
  assert.deepEqual(await fs.readdir(f.manager.operations), []);
});

test('a new build keeps the previous recovery data byte-for-byte even after saving new proof and cancelling install', async t => {
  const f = await fixture(t);
  await fs.mkdir(f.manager.storage);
  const legacy = path.join(f.manager.storage, 'recovery.json');
  const legacyPackage = Buffer.from('previous exact package');
  const oldBuild = 'a'.repeat(64);
  const oldReceipt = { version: '1.0.0', sha256: sha(legacyPackage), helper: oldBuild };
  const legacyBytes = Buffer.from(JSON.stringify(oldReceipt));
  const savedFile = path.join(f.manager.storage, `${oldReceipt.sha256}.vsix`);
  await fs.writeFile(legacy, legacyBytes);
  await fs.writeFile(f.manager.receiptFile(oldBuild), legacyBytes);
  await fs.writeFile(savedFile, legacyPackage);
  assert.equal(await f.manager.recovery(), undefined);
  f.setConsent(false);
  assert.equal((await f.manager.run('1.0.0')).status, 'verified');
  assert.deepEqual(await fs.readFile(legacy), legacyBytes);
  assert.deepEqual(await fs.readFile(f.manager.receiptFile(oldBuild)), legacyBytes);
  assert.deepEqual(await fs.readFile(savedFile), legacyPackage);
  assert.equal((await f.manager.recovery()).version, '1.0.0');
  assert.deepEqual(f.installs, []);
});

test('false, missing, stale and wrong-build runtime reports prevent installation', async t => {
  const f = await fixture(t);
  const good = f.manager.probe;
  for (const type of ['false', 'missing', 'no-interface', 'no-language', 'stale', 'helper', 'version']) {
    f.manager.probe = async (...args) => {
      const report = await good(...args);
      if (type === 'false') report.checks.completion = false;
      if (type === 'missing') delete report.checks.nativeNewChat;
      if (type === 'no-interface') report.checks.interface = false;
      if (type === 'no-language') delete report.checks.language;
      if (type === 'stale') report.attempt = 'old';
      if (type === 'helper') report.helper = 'another build';
      if (type === 'version') report.version = 'other version';
      return report;
    };
    await assert.rejects(f.manager.run('1.0.0'), /не подтвердила/);
  }
  assert.equal(f.installs.length, 0);
});

test('changes during runtime verification cancel installation', async t => {
  const f = await fixture(t);
  const good = f.manager.probe;
  f.manager.probe = async (candidate, ...args) => {
    const result = await good(candidate, ...args);
    await fs.writeFile(candidate.vsix, 'changed during test');
    return result;
  };
  await assert.rejects(f.manager.run('1.0.0'), /Файлы изменились/);
  assert.equal(f.installs.length, 0);
});

test('the updater refuses a substituted prepared package before executing its probe', async t => {
  const f = await fixture(t);
  const prepare = f.manager.prepare;
  f.manager.prepare = async (...args) => {
    const candidate = await prepare(...args);
    await fs.writeFile(candidate.vsix, 'different than the prepared bytes');
    return candidate;
  };
  f.manager.probe = async () => assert.fail('The prepared package changed before its checks');
  await assert.rejects(f.manager.run('1.0.0'), /Файлы изменились/);
  assert.equal(f.installs.length, 0);
  assert.equal(f.approvals.size, 0);
});

test('failed candidate or installation preserves an existing recovery', async t => {
  const f = await fixture(t);
  await f.manager.run('1.0.0');
  const before = await fs.readFile(f.receipt);
  const good = f.manager.probe;
  f.manager.probe = async () => { throw new Error('runtime failed'); };
  await assert.rejects(f.manager.run('1.0.0'), /runtime failed/);
  assert.deepEqual(await fs.readFile(f.receipt), before);
  f.manager.probe = good;
  f.manager.install = async () => { throw new Error('installer failed'); };
  await assert.rejects(f.manager.run('1.0.0'), /Восстановить Codex/);
  assert.deepEqual(await fs.readFile(f.receipt), before);
});

test('cancelled consent and busy sessions never install', async t => {
  const f = await fixture(t);
  f.setConsent(false);
  assert.equal((await f.manager.run('1.0.0')).status, 'verified');
  assert.equal(f.installs.length, 0);
  assert.ok(await f.manager.recovery(), 'A proved backup can be saved without an installation');
  f.setConsent(true); f.setBusy(true);
  await assert.rejects(f.manager.run('1.0.0'), /завершения/);
  await assert.rejects(f.manager.restore(), /завершения/);
});

test('abort and concurrent operations are refused without installation', async t => {
  const f = await fixture(t);
  const abort = new AbortController(); abort.abort();
  await assert.rejects(f.manager.run('1.0.0', abort.signal));
  await f.manager.locked(async () => {
    await assert.rejects(f.manager.run('1.0.0'), /уже выполняется/);
  });
  assert.equal(f.installs.length, 0);
});

test('a stale lock blocks concurrent operations until the old operation has been checked', async t => {
  const f = await fixture(t);
  await fs.mkdir(f.manager.operations, { mode: 0o700 });
  const file = path.join(f.manager.operations, 'operation.lock');
  assert.throws(() => process.kill(2147483647, 0), { code: 'ESRCH' });
  await fs.writeFile(file, JSON.stringify({ pid: 2147483647, nonce: 'stale' }));
  const stale = () => f.manager.locked(() => assert.fail('A stale lock cannot be reclaimed by another operation'));
  await Promise.all([assert.rejects(stale(), /предыдущая операция/i), assert.rejects(stale(), /предыдущая операция/i)]);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).nonce, 'stale');
  await fs.unlink(file);
  const action = async () => {
    const acquired = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.notEqual(acquired.nonce, 'stale');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), acquired);
  };
  const results = await Promise.allSettled([f.manager.locked(action), f.manager.locked(action)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  assert.deepEqual(await fs.readdir(f.manager.operations), []);
});

test('corrupt recovery or a changed helper build cannot be restored', async t => {
  const f = await fixture(t);
  await f.manager.run('1.0.0');
  const saved = await f.manager.recovery();
  await fs.writeFile(saved.file, 'damaged');
  assert.equal(await f.manager.recovery(), undefined);
  await assert.rejects(f.manager.restore(), /резервной версии нет/);
  await fs.writeFile(saved.file, 'tested patched bytes');
  await fs.writeFile(path.join(f.helper, 'extension.js'), 'new helper');
  assert.equal(await f.manager.recovery(), undefined);
  await fs.writeFile(path.join(f.helper, 'extension.js'), 'fixture');
  assert.ok(await f.manager.recovery());
  await fs.writeFile(path.join(f.helper, 'translations/ru.json'), 'changed dictionary');
  assert.equal(await f.manager.recovery(), undefined, 'Translations are part of the verified companion build');
});

test('health check recognizes missing, unsupported, original, valid and changed adapters', async t => {
  const f = await fixture(t), folder = path.join(f.root, 'vendor');
  await fs.mkdir(path.join(folder, 'out'), { recursive: true });
  const profile = { ...f.profile, sourceSha256: sha('original'), patchedSourceSha256: sha('patched') };
  await fs.writeFile(path.join(folder, 'package.json'), JSON.stringify({ name: 'chatgpt', publisher: 'OpenAI', version: '1.0.0' }));
  assert.equal((await inspectInstalled(undefined, [profile], f.helper)).status, 'missing');
  await fs.writeFile(path.join(folder, 'out/extension.js'), 'original');
  assert.equal((await inspectInstalled(folder, [profile], f.helper)).status, 'adapter-missing');
  await fs.writeFile(path.join(folder, 'out/extension.js'), 'patched');
  await fs.writeFile(path.join(folder, 'out/extension.js.before-session-tabs'), 'original');
  await fs.writeFile(path.join(folder, 'out/session-tabs-native.cjs'), 'fixture');
  await fs.writeFile(path.join(folder, 'out/session-tabs-backup.json'), JSON.stringify({
    version: '1.0.0', formatVersion: 2, originalSha256: sha('original'), patchedSha256: sha('patched'),
    bridgeSha256: sha('fixture'), renderer: null,
  }));
  assert.equal((await inspectInstalled(folder, [profile], f.helper)).status, 'ready');
  await fs.writeFile(path.join(folder, 'out/session-tabs-native.cjs'), 'wrong bridge');
  assert.equal((await inspectInstalled(folder, [profile], f.helper)).status, 'changed');
  assert.equal((await inspectInstalled(folder, [], f.helper)).status, 'unsupported');
});

test('downloader accepts only an approved official URL and exact bytes', async t => {
  const f = await fixture(t);
  const profile = { ...f.profile, url: 'https://marketplace.visualstudio.com/_apis/public/gallery/publishers/OpenAI/vsextensions/chatgpt/1.0.0/vspackage' };
  const fetcher = async () => new Response('official bytes');
  await downloadOfficial(profile, path.join(f.root, 'download.vsix'), undefined, fetcher);
  await assert.rejects(downloadOfficial({ ...profile, url: 'http://example.com/package' }, path.join(f.root, 'bad.vsix'), undefined, fetcher), /официальный источник/);
  await assert.rejects(downloadOfficial({ ...profile, vsixSha256: 'wrong' }, path.join(f.root, 'bad-hash.vsix'), undefined, fetcher), /Контрольная сумма/);
});

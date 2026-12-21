'use strict';

const { t, errorText } = require('./i18n');

const fs = require('node:fs/promises');
const { constants, createWriteStream } = require('node:fs');
const { pipeline } = require('node:stream/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

async function openRegular(file) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) throw new Error(t('update.savedChanged'));
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

async function hashFile(file) {
  const hash = createHash('sha256');
  const handle = await openRegular(file);
  try {
    for await (const part of handle.createReadStream({ autoClose: false })) hash.update(part);
  } finally { await handle.close(); }
  return hash.digest('hex');
}

async function copyRegular(source, target) {
  const handle = await openRegular(source);
  try {
    await pipeline(handle.createReadStream({ autoClose: false }), createWriteStream(target, { flags: 'wx', mode: 0o600 }));
  } finally { await handle.close(); }
}

async function ensureDirectory(directory, privateOnly = false) {
  const parent = path.dirname(directory);
  if (await fs.realpath(parent) !== path.resolve(parent)) throw new Error(t('update.privateStorage'));
  try { await fs.mkdir(directory, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & (privateOnly ? 0o077 : 0o022)
    || await fs.realpath(directory) !== path.resolve(directory)) throw new Error(t('update.privateStorage'));
}

async function checkedJobPath(job, file, directory = false) {
  if (typeof file !== 'string' || !file.startsWith(job + path.sep) || await fs.realpath(file) !== file) {
    throw new Error(t('update.privateStorage'));
  }
  const stat = await fs.lstat(file);
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error(t('update.privateStorage'));
}

async function atomicJson(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(value, null, 2) + '\n'); await handle.sync(); }
  finally { await handle.close(); }
  await fs.rename(temporary, file);
}

async function helperHash(helper) {
  const hash = createHash('sha256');
  for (const name of ['package.json', 'extension.js', 'sessions.js', 'titles.js', 'badges.js',
    'i18n.js', 'ui-language.js', 'translations/en.json', 'translations/ru.json', 'package.nls.json', 'package.nls.ru.json',
    'native-bridge.cjs', 'update-core.js', 'update-ui.js', 'compatibility.json',
    'scripts/native_adapter.py', 'scripts/renderer_adapter.py', 'scripts/update_package.py', 'scripts/read_history.py', 'test/update-probe.js']) {
    hash.update(name); hash.update(await fs.readFile(path.join(helper, name)));
  }
  return hash.digest('hex');
}

function profileFor(profiles, version) {
  return profiles.find(profile => profile.version === version && profile.platform === 'darwin-arm64');
}

function versionParts(version) {
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) return;
  const parts = version.split('.').map(Number);
  if (parts.every(Number.isSafeInteger)) return parts;
}

function assertNoDowngrade(target, installed) {
  const wanted = versionParts(target);
  const current = installed === null ? undefined : versionParts(installed);
  if (!wanted || (installed !== null && !current)) throw new Error(t('update.installedUnknown'));
  if (!current) return;
  const difference = wanted.findIndex((number, index) => number !== current[index]);
  if (difference !== -1 && wanted[difference] < current[difference]) {
    throw new Error(t('update.downgradeBlocked', { installed, target }));
  }
}

async function readInstalledVersion(folder, helper) {
  try {
    let version = null;
    if (folder) {
      const manifest = await fs.lstat(path.join(folder, 'package.json'));
      if (!manifest.isFile()) throw new Error();
      const pkg = JSON.parse(await fs.readFile(path.join(folder, 'package.json'), 'utf8'));
      if (pkg.publisher?.toLowerCase() !== 'openai' || pkg.name !== 'chatgpt' || !versionParts(pkg.version)) {
        throw new Error();
      }
      version = pkg.version;
    }
    const registeredExtension = folder || helper;
    if (!registeredExtension || !path.isAbsolute(registeredExtension)) throw new Error();
    const registryPath = path.join(path.dirname(registeredExtension), 'extensions.json');
    if (!(await fs.lstat(registryPath)).isFile()) throw new Error();
    const registry = JSON.parse(await fs.readFile(registryPath, 'utf8'));
    const entries = registry.filter(item => item.identifier?.id?.toLowerCase() === 'openai.chatgpt');
    const matching = (entry, directory, release) =>
      entry.relativeLocation === path.basename(directory) && entry.version === release;
    if (folder) {
      if (entries.length !== 1 || !matching(entries[0], folder, version)) throw new Error();
    } else {
      // Use the companion's actual registered location to confirm which registry
      // is authoritative when no official extension is exposed to this host.
      const pkg = JSON.parse(await fs.readFile(path.join(helper, 'package.json'), 'utf8'));
      const helperId = `${pkg.publisher}.${pkg.name}`.toLowerCase();
      if (entries.length || !registry.some(entry => entry.identifier?.id?.toLowerCase() === helperId
        && matching(entry, helper, pkg.version))) throw new Error();
    }
    return version;
  } catch { throw new Error(t('update.installedUnknown')); }
}

async function exists(file) {
  return fs.lstat(file).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
}

function sameKeys(value, expected) {
  return value && Object.keys(value).length === expected.length
    && expected.every(key => Object.hasOwn(value, key));
}

async function inspectInstalled(folder, profiles, helper) {
  if (!folder) return { status: 'missing', message: t('health.missing') };
  let pkg;
  try { pkg = JSON.parse(await fs.readFile(path.join(folder, 'package.json'), 'utf8')); }
  catch { return { status: 'unreadable', message: t('health.unreadable') }; }
  if (!pkg || !versionParts(pkg.version)) return { status: 'unreadable', message: t('health.unreadable') };
  const profile = profileFor(profiles, pkg.version);
  if (typeof pkg?.publisher !== 'string' || pkg.publisher.toLowerCase() !== 'openai' || pkg.name !== 'chatgpt' || !profile) {
    return { status: 'unsupported', version: pkg.version, message: t('health.unsupported', { version: pkg.version }) };
  }
  try {
    const source = await hashFile(path.join(folder, 'out/extension.js'));
    if (source === profile.sourceSha256) {
      const remnants = await Promise.all(['extension.js.before-session-tabs', 'session-tabs-backup.json',
        'session-tabs-native.cjs', 'session-tabs-renderer-original.js'].map(file => exists(path.join(folder, 'out', file))));
      if (remnants.some(Boolean) || (profile.renderer
        && await hashFile(path.join(folder, profile.renderer.path)) !== profile.renderer.originalSha256)) {
        return { status: 'changed', version: pkg.version, message: t('health.changed') };
      }
      return { status: 'adapter-missing', version: pkg.version, message: t('health.adapterMissing') };
    }
    const [bridge, expectedBridge, backup, manifest] = await Promise.all([
      hashFile(path.join(folder, 'out/session-tabs-native.cjs')),
      hashFile(path.join(helper, 'native-bridge.cjs')),
      hashFile(path.join(folder, 'out/extension.js.before-session-tabs')),
      fs.readFile(path.join(folder, 'out/session-tabs-backup.json'), 'utf8').then(JSON.parse),
    ]);
    if (source !== profile.patchedSourceSha256 || backup !== profile.sourceSha256
      || !sameKeys(manifest, ['formatVersion', 'version', 'originalSha256', 'patchedSha256', 'bridgeSha256', 'renderer'])
      || manifest?.formatVersion !== 2 || manifest.version !== pkg.version
      || manifest.originalSha256 !== backup || manifest.patchedSha256 !== source || manifest.bridgeSha256 !== bridge) {
      return { status: 'changed', version: pkg.version, message: t('health.changed') };
    }
    if (profile.renderer) {
      const renderer = await hashFile(path.join(folder, profile.renderer.path));
      const originalRenderer = await hashFile(path.join(folder, 'out/session-tabs-renderer-original.js'));
      const tracked = manifest.renderer;
      if (renderer !== profile.renderer.patchedSha256 || originalRenderer !== profile.renderer.originalSha256
        || !sameKeys(tracked, ['path', 'backupPath', 'originalSha256', 'patchedSha256', 'revision'])
        || tracked?.path !== profile.renderer.path || tracked.backupPath !== 'out/session-tabs-renderer-original.js'
        || tracked.originalSha256 !== originalRenderer || tracked.patchedSha256 !== renderer
        || tracked.revision !== 'css-preload-native-imports-v2') {
        return { status: 'changed', version: pkg.version, message: t('health.rendererChanged') };
      }
    } else if (manifest.renderer !== null || await exists(path.join(folder, 'out/session-tabs-renderer-original.js'))) {
      return { status: 'changed', version: pkg.version, message: t('health.rendererChanged') };
    }
    if (bridge !== expectedBridge) {
      if (profile.previousAttachmentBridgeSha256s?.includes(bridge)) return { status: 'previous-attachment', version: pkg.version,
        message: t('health.previousAttachment') };
      return { status: 'changed', version: pkg.version, message: t('health.changed') };
    }
    if (profile.tabsVerified !== true) return { status: 'tabs-unverified', version: pkg.version, integrity: true,
      message: t('health.tabsUnverified', { version: pkg.version }) };
    return { status: 'ready', version: pkg.version, integrity: true, message: t('health.ready', { version: pkg.version }) };
  } catch { return { status: 'changed', version: pkg.version, message: t('health.damaged') }; }
}

async function downloadOfficial(profile, file, signal, fetcher = fetch) {
  const url = new URL(profile.url);
  if (url.protocol !== 'https:' || url.hostname !== 'marketplace.visualstudio.com'
    || !url.pathname.startsWith('/_apis/public/gallery/publishers/OpenAI/vsextensions/chatgpt/')) {
    throw new Error(t('update.officialOnly'));
  }
  const boundedSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(180000)]);
  const response = await fetcher(url, { signal: boundedSignal });
  if (!response.ok || !response.body) throw new Error(t('update.downloadFailed', { status: response.status }));
  const hash = createHash('sha256');
  let size = 0;
  const stream = await fs.open(file, 'wx', 0o600);
  try {
    // fetch decodes HTTP gzip; checksum is for the actual VSIX, not transport bytes.
    for await (const chunk of response.body) {
      signal?.throwIfAborted();
      size += chunk.length;
      if (size > 1500 * 1024 * 1024) throw new Error(t('update.tooLarge'));
      hash.update(chunk); await stream.writeFile(chunk);
    }
  } finally { await stream.close(); }
  if (hash.digest('hex') !== profile.vsixSha256) throw new Error(t('update.badChecksum'));
}

class UpdateManager {
  constructor({ storage, helper, profiles, prepare, verifyCandidate, probe, install, download = downloadOfficial, confirmInstall,
    getInstalledVersion, recoveryApproval, isBusy = () => false }) {
    if (typeof verifyCandidate !== 'function') throw new Error(t('update.verifierRequired'));
    if (typeof getInstalledVersion !== 'function') throw new Error(t('update.installedUnknown'));
    if (typeof recoveryApproval?.get !== 'function' || typeof recoveryApproval?.save !== 'function') {
      throw new Error(t('update.approvalRequired'));
    }
    Object.assign(this, { storage, helper, profiles, prepare, verifyCandidate, probe, install, download, confirmInstall,
      getInstalledVersion, recoveryApproval, isBusy });
    this.operations = path.join(path.dirname(storage), 'update-operations');
  }
  receiptFile(build) { return path.join(this.storage, `recovery-${build}.json`); }
  async locked(action) {
    await ensureDirectory(path.dirname(this.storage));
    await ensureDirectory(this.operations, true);
    await ensureDirectory(this.storage);
    const file = path.join(this.operations, 'operation.lock');
    const nonce = randomUUID();
    let handle;
    try { handle = await fs.open(file, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const lock = await openRegular(file);
      let previous;
      try {
        previous = JSON.parse(await lock.readFile('utf8'));
      } catch { throw new Error(t('update.lockUnverified')); }
      finally { await lock.close(); }
      if (!Number.isSafeInteger(previous?.pid) || previous.pid < 1) throw new Error(t('update.lockUnverified'));
      try { process.kill(previous.pid, 0); }
      catch (failure) {
        if (failure.code === 'ESRCH') throw new Error(t('update.staleLock'));
        if (failure.code !== 'EPERM') throw failure;
      }
      throw new Error(t('update.alreadyRunning'));
    }
    await handle.writeFile(JSON.stringify({ pid: process.pid, nonce }));
    await handle.close();
    try { return await action(); }
    finally {
      try {
        if (JSON.parse(await fs.readFile(file, 'utf8')).nonce === nonce) await fs.unlink(file);
      } catch { /* A lock owned by another process must not be removed. */ }
    }
  }
  async withJob(action) {
    const job = await fs.mkdtemp(path.join(this.operations, 'job-'));
    try { return await action(job); }
    finally { await fs.rm(job, { recursive: true, force: true }); }
  }
  async approvedRecovery() {
    try {
      if (await fs.realpath(this.storage) !== this.storage) return undefined;
      const build = await helperHash(this.helper);
      const fileHandle = await openRegular(this.receiptFile(build));
      let receipt;
      try { receipt = JSON.parse(await fileHandle.readFile('utf8')); }
      finally { await fileHandle.close(); }
      const profile = profileFor(this.profiles, receipt.version);
      const approval = await this.recoveryApproval.get(build);
      if (typeof receipt.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.sha256) || profile?.packageRestoreVerified !== true
        || approval?.sha256 !== receipt.sha256 || approval.version !== receipt.version || approval.helper !== receipt.helper
        || approval.receiptId !== receipt.receiptId
        || (receipt.receiptId !== undefined && (typeof receipt.receiptId !== 'string' || !/^[a-f0-9-]{36}$/.test(receipt.receiptId)))
        || receipt.helper !== build) return undefined;
      const file = path.join(this.storage, `${receipt.sha256}.vsix`);
      return { version: receipt.version, helper: receipt.helper, sha256: receipt.sha256, receiptId: receipt.receiptId, file };
    } catch { return undefined; }
  }
  async recovery() {
    try {
      const saved = await this.approvedRecovery();
      if (saved && await hashFile(saved.file) === saved.sha256) return saved;
    } catch { /* A changed cache cannot be offered for restoration. */ }
  }
  async publishSetupRecovery(job, record, checkTarget) {
    // A fresh ID keeps an approval from activating a receipt left by an earlier attempt.
    const approval = { ...record, receiptId: randomUUID() };
    const staged = path.join(job, 'verified-recovery.json');
    const receipt = this.receiptFile(approval.helper);
    await atomicJson(staged, { ...approval, verifiedAt: new Date().toISOString() });
    const owned = await fs.lstat(staged);
    const previous = await this.recovery();
    await checkTarget();
    if (previous) return { status: 'recovery-kept', version: previous.version };

    await this.recoveryApproval.save(approval);
    const recorded = await this.recoveryApproval.get(approval.helper);
    if (!Object.keys(approval).every(key => recorded?.[key] === approval[key])) throw new Error(t('update.setupUnverified'));
    const existing = await this.recovery();
    await checkTarget();
    if (existing) return { status: 'recovery-kept', version: existing.version };
    await fs.rename(staged, receipt);

    try {
      const saved = await this.recovery();
      if (saved?.receiptId !== approval.receiptId || saved.version !== approval.version
          || saved.sha256 !== approval.sha256 || saved.helper !== approval.helper) throw new Error(t('update.setupUnverified'));
      await checkTarget();
      return { status: 'recovery-saved', version: approval.version };
    } catch (error) {
      try {
        const current = await fs.lstat(receipt);
        if (current.isFile() && current.dev === owned.dev && current.ino === owned.ino) await fs.unlink(receipt);
      } catch { /* Leave a changed or inaccessible receipt alone. */ }
      throw error;
    }
  }
  async run(version, signal, { saveOnly = false, expectedInstalled } = {}) {
    return this.locked(async () => {
      if (this.isBusy()) throw new Error(t('update.waitForReplies'));
      const profile = profileFor(this.profiles, version);
      if (!profile) throw new Error(t('update.unsupported', { version }));
      if (profile.managedInstallVerified !== true) throw new Error(t('update.pending'));
      if (saveOnly && profile.packageRestoreVerified !== true) throw new Error(t('update.setupUnavailable', { version }));
      signal?.throwIfAborted();
      const readInstalled = async () => {
        const installed = await this.getInstalledVersion();
        if (expectedInstalled !== undefined && installed !== expectedInstalled) {
          throw new Error(t('update.verifiedInstallChanged'));
        }
        return installed;
      };
      const installed = await readInstalled();
      if (saveOnly && version !== installed) throw new Error(t('update.setupVersionChanged', { version }));
      assertNoDowngrade(version, installed);
      const build = await helperHash(this.helper);
      const checkSaveTarget = saveOnly ? async () => {
        if (await helperHash(this.helper) !== build) throw new Error(t('update.setupChanged'));
        if (await this.getInstalledVersion() !== version) throw new Error(t('update.setupVersionChanged', { version }));
        signal?.throwIfAborted();
        if (this.isBusy()) throw new Error(t('update.waitForReplies'));
      } : undefined;
      if (saveOnly) {
        const saved = await this.recovery();
        await checkSaveTarget();
        if (saved) return { status: 'recovery-kept', version: saved.version };
      }
      return this.withJob(async job => {
      const original = path.join(job, 'official.vsix');
      if (expectedInstalled !== undefined) await readInstalled();
      await this.download(profile, original, signal);
      signal?.throwIfAborted();
      // Verify again independently of the downloader and before extraction/execution.
      if (await hashFile(original) !== profile.vsixSha256) throw new Error(t('update.originalChecksum'));
      const candidate = await this.prepare(original, job, profile, signal);
      await checkedJobPath(job, candidate.vsix);
      await checkedJobPath(job, candidate.vendor, true);
      await checkedJobPath(job, candidate.extensionsDir, true);
      const candidateHash = await hashFile(candidate.vsix);
      if (candidate.version !== version || candidate.sha256 !== candidateHash) throw new Error(t('update.filesChanged'));
      await this.verifyCandidate(candidate, signal);
      const attempt = randomUUID();
      const evidence = await this.probe(candidate, job, { attempt, helper: build, version }, signal);
      const required = ['isolation', 'nativeTabs', 'titles', 'completion', 'acknowledgement', 'nativeNewChat', 'interface', 'language'];
      if (evidence.attempt !== attempt || evidence.helper !== build || evidence.success !== true
        || evidence.version !== version || !required.every(key => evidence.checks?.[key] === true)) {
        throw new Error(t('update.probeFailed'));
      }
      if (await hashFile(candidate.vsix) !== candidateHash || await helperHash(this.helper) !== build) {
        throw new Error(t('update.filesChanged'));
      }
      await this.verifyCandidate(candidate, signal);
      signal?.throwIfAborted();
      if (this.isBusy()) throw new Error(t('update.sessionStarted'));
      // Only a profile with independent restore evidence may become a recovery.
      if (profile.packageRestoreVerified === true) {
        const saved = await this.recovery();
        await checkSaveTarget?.();
        if (saveOnly && saved) return { status: 'recovery-kept', version: saved.version };
        if (!saved) {
          const cached = path.join(this.storage, `${candidateHash}.vsix`);
          try { await copyRegular(candidate.vsix, cached); }
          catch (error) { if (error.code !== 'EEXIST' || await hashFile(cached) !== candidateHash) throw error; }
          if (await hashFile(cached) !== candidateHash) throw new Error(t('update.savedChanged'));
          const approval = { version, sha256: candidateHash, helper: build };
          if (saveOnly) return this.publishSetupRecovery(job, approval, checkSaveTarget);
          await atomicJson(this.receiptFile(build), { ...approval, verifiedAt: new Date().toISOString() });
          await this.recoveryApproval.save(approval);
        }
      }
      if (saveOnly) throw new Error(t('update.setupUnavailable', { version }));
      if (expectedInstalled !== undefined) await readInstalled();
      if (!await this.confirmInstall(version)) return { status: 'verified', version };
      if (await hashFile(candidate.vsix) !== candidateHash || await helperHash(this.helper) !== build) throw new Error(t('update.savedChanged'));
      assertNoDowngrade(version, await readInstalled());
      if (this.isBusy()) throw new Error(t('update.busy'));
      signal?.throwIfAborted();
      try { await this.install(candidate.vsix, version); }
      catch (error) {
        throw new Error(t('update.installFailed', { message: errorText(error) }));
      }
      return { status: 'installed', version };
      });
    });
  }
  async restore() {
    return this.locked(async () => {
      if (this.isBusy()) throw new Error(t('update.waitForReplies'));
      const saved = await this.recovery();
      if (!saved) throw new Error(t('update.noRecovery'));
      const installed = await this.getInstalledVersion();
      if (!await this.confirmInstall(saved.version, true, installed)) return { status: 'cancelled' };
      return this.withJob(async job => {
        const staged = path.join(job, 'recovery.vsix');
        try {
          await copyRegular(saved.file, staged);
          if (await hashFile(staged) !== saved.sha256) throw new Error();
        } catch { throw new Error(t('update.restorePostponed')); }
        const stillSaved = await this.approvedRecovery();
        if (stillSaved?.sha256 !== saved.sha256 || stillSaved.version !== saved.version
          || stillSaved.helper !== saved.helper || stillSaved.receiptId !== saved.receiptId) throw new Error(t('update.restorePostponed'));
        const current = await this.getInstalledVersion();
        if (this.isBusy() || current !== installed) throw new Error(t('update.restorePostponed'));
        await this.install(staged, saved.version);
        return { status: 'restored', version: saved.version };
      });
    });
  }
}

module.exports = { hashFile, atomicJson, helperHash, profileFor, readInstalledVersion, inspectInstalled, downloadOfficial, UpdateManager };

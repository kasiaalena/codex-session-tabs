'use strict';

const { t, errorText } = require('./i18n');

const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { UpdateManager, inspectInstalled, profileFor, readInstalledVersion, atomicJson } = require('./update-core');

function runChild(command, args, { env, signal, timeout = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', failure = '', finished = false, stopping = false, forced;
    const kill = name => { try { process.kill(-child.pid, name); } catch { child.kill(name); } };
    const stop = () => {
      if (stopping || finished) return;
      stopping = true;
      kill('SIGTERM');
      forced = setTimeout(() => {
        if (!finished && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 1500);
    };
    const timer = timeout === null ? undefined : setTimeout(() => { failure = t('update.timeout'); stop(); }, timeout);
    signal?.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', part => { if (output.length < 1024 * 1024) output += part; });
    // Keep private subprocess diagnostics local; do not expose raw environment/logs.
    child.stderr.on('data', () => {});
    const complete = error => {
      if (finished) return; finished = true;
      clearTimeout(timer); clearTimeout(forced); signal?.removeEventListener('abort', stop);
      if (signal?.aborted) reject(new Error(t('update.cancelled')));
      else if (failure) reject(new Error(failure));
      else if (error) reject(error); else resolve(output);
    };
    child.once('error', () => complete(new Error(t('update.launchFailed'))));
    child.once('exit', (code, exitSignal) => complete(code === 0 && !exitSignal
      ? undefined : new Error(t('update.checkFailed'))));
    if (signal?.aborted) stop();
  });
}

async function latestStable(helper, signal) {
  return JSON.parse(await runChild('python3', [path.join(helper, 'scripts/update_package.py'), '--latest'], { signal, timeout: 45000 }));
}

function previewNotice(profile) {
  if (profile?.preview !== true) return '';
  return t(profile.tabsVerified === true ? 'update.previewNotice' : 'update.previewPending');
}

function confirmationMessage(version, restoring, profile, installed) {
  const key = restoring ? (installed && installed !== version ? 'update.confirmRestoreReplace' : 'update.confirmRestore')
    : 'update.confirmInstall';
  const message = t(key, { version, installed });
  const previewText = previewNotice(profile);
  return previewText ? `${message} ${previewText}` : message;
}

const compareVersions = new Intl.Collator('en', { numeric: true }).compare;
const officialCodexPackages = 'https://marketplace.visualstudio.com/_apis/public/gallery/publishers/OpenAI/vsextensions/chatgpt/';

function isPinnedInstallProfile(profile) {
  return profile.platform === 'darwin-arm64' && profile.managedInstallVerified === true
    && typeof profile.version === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(profile.version)
    && typeof profile.vsixSha256 === 'string' && /^[a-f0-9]{64}$/.test(profile.vsixSha256)
    && profile.url === `${officialCodexPackages}${profile.version}/vspackage?targetPlatform=darwin-arm64`;
}

function activateUpdates(context, output, isBusy) {
  const profiles = require('./compatibility.json');
  const helper = context.extensionPath;
  const storage = path.join(context.globalStorageUri.fsPath, 'updates');
  const testMode = context.extensionMode === vscode.ExtensionMode.Test;
  let disposed = false, checking, last, notice, pendingReload;
  const vendorPath = () => vscode.extensions.getExtension('openai.chatgpt')?.extensionPath;
  const installedVersion = () => readInstalledVersion(vendorPath(), helper);
  const requireLocalMac = () => {
    if (process.platform !== 'darwin' || process.arch !== 'arm64' || vscode.env.remoteName) {
      throw new Error(t('update.macOnly'));
    }
  };
  const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 30);
  bar.command = 'codexSessionTabs.updateStatus';
  const manager = new UpdateManager({ storage, helper, profiles, isBusy, getInstalledVersion: installedVersion,
    recoveryApproval: {
      get: build => context.globalState.get(`approvedRecovery:${build}`),
      save: value => context.globalState.update(`approvedRecovery:${value.helper}`, value),
    },
    download: async (profile, file, signal) => {
      await runChild('python3', [path.join(helper, 'scripts/update_package.py'),
        '--download-profile', JSON.stringify(profile), '--output', file], { signal, timeout: 600000 });
    },
    prepare: async (original, job, profile, signal) => {
      const policy = path.join(job, 'profile.json');
      await fs.writeFile(policy, JSON.stringify(profile));
      const result = await runChild('python3', [path.join(helper, 'scripts/update_package.py'),
        '--vsix', original, '--destination', path.join(job, 'candidate'),
        '--helper', helper, '--profile', policy], { signal });
      return JSON.parse(result);
    },
    verifyCandidate: async (candidate, signal) => {
      await runChild('python3', [path.join(helper, 'scripts/update_package.py'),
        '--verify-tree', candidate.vendor, '--expected-tree', candidate.treeSha256], { signal });
    },
    probe: async (candidate, job, evidence, signal) => {
      const parent = testMode && process.env.CODEX_TABS_LAB_PROFILES || os.tmpdir();
      await fs.mkdir(parent, { recursive: true });
      const userData = await fs.mkdtemp(path.join(parent, 'q'));
      let failed = false;
      try {
        // Keep the disposable VS Code profile short enough for its socket. The
        // staged package and probe evidence stay in the private job.
        if (Buffer.byteLength(path.join(userData, '1.14-main.sock')) > 100) throw new Error(t('update.longPath'));
        await fs.mkdir(path.join(userData, 'User'), { recursive: true });
        const codexHome = path.join(userData, 'c');
        await fs.mkdir(codexHome);
        await fs.writeFile(path.join(userData, 'User/settings.json'), JSON.stringify({
          'extensions.autoUpdate': 'off', 'extensions.autoCheckUpdates': false,
          'update.mode': 'none', 'telemetry.telemetryLevel': 'off',
          'workbench.startupEditor': 'none', 'window.restoreWindows': 'none',
        }));
        const reportFile = path.join(job, 'probe-report.json');
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
          ['HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', '__CF_USER_TEXT_ENCODING'].includes(key)));
        Object.assign(env, { CODEX_HOME: codexHome, CODEX_TABS_PROBE: '1',
          CODEX_TABS_PROBE_REPORT: reportFile, CODEX_TABS_PROBE_VENDOR: candidate.vendor,
          CODEX_TABS_PROBE_USER_DATA: userData, CODEX_TABS_PROBE_HELPER: helper,
          CODEX_TABS_PROBE_EVIDENCE: JSON.stringify(evidence) });
        const macos = path.resolve(vscode.env.appRoot, '../../MacOS');
        const names = await fs.readdir(macos);
        const binary = names.find(name => name === 'Code') || names.find(name => name === 'Electron');
        if (!binary) throw new Error(t('update.binaryMissing'));
        let report;
        try { await runChild(path.join(macos, binary), ['--new-window', '--user-data-dir=' + userData,
          '--shared-data-dir=' + path.resolve(userData, 'shared'),
          '--extensions-dir=' + candidate.extensionsDir, '--extensionDevelopmentPath=' + helper,
          '--extensionTestsPath=' + path.join(helper, 'test/update-probe.js'),
          '--skip-welcome', '--skip-release-notes', '--disable-updates',
          // A background/covered test window must continue loading its renderer.
          // These Chromium scheduling flags apply only to the disposable process.
          '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
          '--disable-backgrounding-occluded-windows'], { env, signal, timeout: 110000 }); }
        finally {
          try {
            report = JSON.parse(await fs.readFile(reportFile, 'utf8'));
            await atomicJson(path.join(storage, 'last-probe.json'), report);
            if (report?.error) output.appendLine(t('log.probe', { message: report.error }));
          } catch { /* Missing report is a failed probe, never success. */ }
        }
        if (report?.finished !== true || report.attempt !== evidence.attempt
          || report.helper !== evidence.helper || report.version !== evidence.version) {
          throw new Error(t('update.probeFailed'));
        }
        // UpdateManager also verifies success, every UI check and the package again.
        return report;
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        try { await fs.rm(userData, { recursive: true, force: true }); }
        catch (error) { if (!failed) throw error; }
      }
    },
    install: async (file, version) => {
      const before = vscode.extensions.getExtension('openai.chatgpt')?.extensionPath;
      await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(file));
      // The running host may still expose the old extension path until reload.
      // Inspect the on-disk installation without altering VS Code's registry.
      const after = vscode.extensions.getExtension('openai.chatgpt')?.extensionPath;
      const roots = [...new Set([after && path.dirname(after), before && path.dirname(before),
        path.dirname(helper), context.globalState.get('codexExtensionsRoot')].filter(value => value && path.isAbsolute(value)))];
      for (const parent of roots) {
        try {
          const installed = JSON.parse(await fs.readFile(path.join(parent, 'extensions.json'), 'utf8'));
          const entries = installed.filter(item => item.identifier?.id?.toLowerCase() === 'openai.chatgpt');
          const [entry] = entries;
          if (entries.length !== 1 || entry.version !== version || !entry.relativeLocation
            || path.basename(entry.relativeLocation) !== entry.relativeLocation || /[\\:]/.test(entry.relativeLocation)
            || ['.', '..'].includes(entry.relativeLocation)) continue;
          const health = await inspectInstalled(path.join(parent, entry.relativeLocation), profiles, helper);
          if (health.integrity === true && health.version === version) {
            pendingReload = version;
            return;
          }
        } catch { /* Check other previously observed official extension roots. */ }
      }
      throw new Error(t('update.installUnverified'));
    },
    confirmInstall: async (version, restoring, installed) => {
      const action = restoring ? t('action.restore') : t('action.install');
      return await vscode.window.showWarningMessage(
        confirmationMessage(version, restoring, profileFor(profiles, version), installed),
        { modal: true }, action) === action;
    },
  });
  // Development tests still use all production hash/runtime checks; this only
  // avoids downloading the same 400 MB official package for every isolated run.
  if (testMode && process.env.CODEX_TABS_LAB_OFFICIAL) {
    manager.download = async (_profile, file) => fs.copyFile(process.env.CODEX_TABS_LAB_OFFICIAL, file);
  }
  const reloadNotice = message => {
    const label = t('action.reload');
    vscode.window.showInformationMessage(message, label)
      .then(action => { if (action === label) return vscode.commands.executeCommand('workbench.action.reloadWindow'); }, () => {});
  };
  const canSetupRecovery = state => {
    const profile = profileFor(profiles, state.version);
    return state.integrity === true && ['ready', 'tabs-unverified'].includes(state.status)
      && profile?.managedInstallVerified === true && profile.packageRestoreVerified === true;
  };
  const run = async ({ restoring = false, setupVersion, targetVersion, expectedInstalled } = {}) => {
    requireLocalMac();
    if (pendingReload) throw new Error(t('health.reload'));
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
      title: setupVersion ? t('update.progressSetup', { version: setupVersion })
        : restoring ? t('update.progressRestore') : t('update.progressCheck'), cancellable: !restoring },
    async (_progress, token) => {
      const abort = new AbortController();
      const cancel = token.onCancellationRequested(() => abort.abort());
      try {
        if (setupVersion) {
          const result = await manager.run(setupVersion, abort.signal, { saveOnly: true });
          const message = result.status === 'recovery-kept' ? 'update.setupKept' : 'update.setupSaved';
          vscode.window.showInformationMessage(t(message, { version: result.version }));
          return result;
        }
        if (!restoring) {
          if (!targetVersion) {
            const release = testMode && process.env.CODEX_TABS_LAB_OFFICIAL
              ? { latest: profiles.find(profile => profile.managedInstallVerified === true)?.version }
              : await latestStable(helper, abort.signal);
            if (profileFor(profiles, release.latest)?.managedInstallVerified !== true) {
              vscode.window.showInformationMessage(t('update.latestUnsupported', { version: release.latest }));
              return { status: 'unsupported', version: release.latest };
            }
            targetVersion = release.latest;
          }
          abort.signal.throwIfAborted();
          const result = await manager.run(targetVersion, abort.signal, { expectedInstalled });
          return afterPackageChange(result);
        }
        return afterPackageChange(await manager.restore());
      } finally { cancel.dispose(); }
    });
  };
  const chooseVerifiedInstall = async () => {
    requireLocalMac();
    if (pendingReload) throw new Error(t('health.reload'));
    if (isBusy()) throw new Error(t('update.waitForReplies'));
    const installed = await installedVersion();
    const pinned = profiles.filter(isPinnedInstallProfile);
    const eligible = pinned.filter(profile => installed === null || compareVersions(profile.version, installed) >= 0);
    if (!eligible.length) {
      vscode.window.showInformationMessage(pinned.length
        ? t('update.verifiedInstallOlder', { installed })
        : t('update.verifiedInstallUnavailable'));
      return { status: 'unavailable' };
    }
    const choices = eligible.sort((a, b) => compareVersions(b.version, a.version)).map(({ version }) => ({
      label: version,
      version,
      description: t(version === installed ? 'update.verifiedInstallReinstall' : 'action.install'),
      detail: t('update.verifiedInstallOfficial'),
    }));
    const selected = await vscode.window.showQuickPick(choices, {
      title: t('update.chooseVerifiedInstall'),
      placeHolder: installed === null ? t('health.missing') : t('update.verifiedInstallCurrent', { installed }),
    });
    const choice = choices.find(item => item.version === selected?.version);
    if (!choice) return { status: 'cancelled' };
    if (await installedVersion() !== installed) throw new Error(t('update.verifiedInstallChanged'));
    return run({ targetVersion: choice.version, expectedInstalled: installed });
  };
  const afterPackageChange = async result => {
    await check();
    if (['installed', 'restored'].includes(result.status)) {
      await context.globalState.update('managedCodexVersion', result.version);
      reloadNotice(t('update.installed'));
    }
    return result;
  };
  const runAttach = async () => {
    requireLocalMac();
    if (pendingReload) throw new Error(t('health.reload'));
    return manager.locked(async () => {
      if (isBusy()) throw new Error(t('update.waitForReplies'));
      const folder = vendorPath();
      const version = await installedVersion();
      if (profileFor(profiles, version)?.attachVerified !== true || !folder) throw new Error(t('attach.unsupported'));
      const adapter = async (...args) => {
        try {
          // A timeout is safe for the read-only preflight. Killing a writer mid-transaction is not.
          const output = await runChild('python3', ['-B', path.join(helper, 'scripts/native_adapter.py'),
            '--extension-dir', folder, ...args], { timeout: args[0] === '--attach' ? null : 30000 });
          const result = JSON.parse(output);
          if (result.version !== version || !['original', 'previous', 'attached'].includes(result.status)
            || !/^[a-f0-9]{64}$/.test(result.token)) throw new Error();
          return result;
        } catch { throw new Error(t('attach.refused')); }
      };
      const planned = await adapter('--inspect-attachment');
      if (planned.status === 'attached') {
        vscode.window.showInformationMessage(t('attach.already', { version }));
        return { status: 'already-attached', version };
      }
      const action = t('action.attach');
      const key = planned.status === 'previous' ? 'attach.confirmRefresh' : 'attach.confirm';
      if (await vscode.window.showWarningMessage(t(key, { version }), { modal: true }, action) !== action) {
        return { status: 'cancelled', version };
      }
      if (isBusy()) throw new Error(t('update.waitForReplies'));
      if (vendorPath() !== folder || await installedVersion() !== version) throw new Error(t('attach.refused'));
      const applied = await adapter('--attach', planned.token);
      if (applied.status !== planned.status) throw new Error(t('attach.refused'));
      pendingReload = version;
      await check();
      reloadNotice(t('attach.completed', { version }));
      return { status: 'attached', version };
    });
  };
  const safe = action => async () => {
    try { return await action(); }
    catch (error) { const message = errorText(error); output.appendLine(t('log.update', { message })); vscode.window.showErrorMessage(message); return { status: 'error', message }; }
  };
  async function check() {
    if (vscode.env?.remoteName) return last = { status: 'remote', message: t('update.macOnly') };
    if (checking) return checking;
    checking = (async () => {
      const vendor = vscode.extensions.getExtension('openai.chatgpt');
      if (vendor && context.globalState.get('codexExtensionsRoot') !== path.dirname(vendor.extensionPath)) {
        await context.globalState.update('codexExtensionsRoot', path.dirname(vendor.extensionPath));
      }
      last = pendingReload ? { status: 'reload-required', version: pendingReload,
        message: t('health.reload') }
        : await inspectInstalled(vendor?.extensionPath, profiles, helper);
      if (disposed) return last;
      bar.text = `$(shield) Codex Tabs${last.status === 'ready' ? '' : last.status === 'tabs-unverified' ? ' $(info)' : ' $(warning)'}`;
      bar.tooltip = last.message;
      bar.show();
      if (notice !== last.status && context.extensionMode === vscode.ExtensionMode.Production) {
        notice = last.status;
        const profile = profileFor(profiles, last.version);
        if (last.status === 'tabs-unverified') {
          vscode.window.showInformationMessage(last.message);
        } else if (profile?.attachVerified === true && ['adapter-missing', 'previous-attachment'].includes(last.status)) {
          const label = t('action.attach');
          vscode.window.showWarningMessage(last.message, label)
            .then(action => { if (action === label) return safe(runAttach)(); }, () => {});
        } else if (!['ready', 'reload-required'].includes(last.status)) {
          const restore = await manager.recovery();
          const label = t('action.restoreCodex');
          vscode.window.showWarningMessage(last.message, ...(restore ? [label] : []))
            .then(action => { if (restore && action === label) return safe(() => run({ restoring: true }))(); }, () => {});
        } else if (canSetupRecovery(last) && !await manager.recovery()) {
          const { version } = last;
          const label = t('action.setup');
          vscode.window.showInformationMessage(t('update.setupNotice', { version }), label)
            .then(action => { if (action === label) return safe(() => run({ setupVersion: version }))(); }, () => {});
        }
      }
      return last;
    })();
    try { return await checking; } finally { checking = undefined; }
  }
  context.subscriptions.push(bar,
    vscode.commands.registerCommand('codexSessionTabs.attach', safe(runAttach)),
    vscode.commands.registerCommand('codexSessionTabs.checkUpdate', safe(run)),
    vscode.commands.registerCommand('codexSessionTabs.installVerified', safe(chooseVerifiedInstall)),
    vscode.commands.registerCommand('codexSessionTabs.restoreCodex', safe(() => run({ restoring: true }))),
    vscode.commands.registerCommand('codexSessionTabs.updateStatus', async () => {
      const state = await check();
      if (state.status === 'remote') {
        vscode.window.showInformationMessage(state.message);
        return state;
      }
      const checkLabel = t('action.checkUpdate'), restoreLabel = t('action.restore');
      const attachLabel = t('action.attach'), setupLabel = t('action.setup');
      const profile = profileFor(profiles, state.version);
      const actions = [];
      if (profile?.attachVerified === true && ['adapter-missing', 'previous-attachment'].includes(state.status)) actions.push(attachLabel);
      if (profile?.managedInstallVerified === true && state.status !== 'reload-required') actions.push(checkLabel);
      if (state.status !== 'reload-required') {
        if (await manager.recovery()) actions.push(restoreLabel);
        else if (canSetupRecovery(state)) actions.push(setupLabel);
      }
      const showStatus = ['ready', 'reload-required', 'tabs-unverified'].includes(state.status)
        ? vscode.window.showInformationMessage : vscode.window.showWarningMessage;
      const action = await showStatus(state.message, ...actions);
      if (!actions.includes(action)) return state;
      if (action === attachLabel) return safe(runAttach)();
      if (action === checkLabel) return safe(run)();
      if (action === restoreLabel) return safe(() => run({ restoring: true }))();
      if (action === setupLabel) return safe(() => run({ setupVersion: state.version }))();
      return state;
    }),
    vscode.extensions.onDidChange(() => check().catch(error => output.appendLine(error.message))),
  );
  const timer = setInterval(() => check().catch(error => output.appendLine(error.message)), 15000);
  context.subscriptions.push({ dispose: () => { disposed = true; clearInterval(timer); } });
  check().catch(error => output.appendLine(error.message));
  return { manager, check, get status() { return last; } };
}

module.exports = { activateUpdates, runChild, latestStable, previewNotice, confirmationMessage };

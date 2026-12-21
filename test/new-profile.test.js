'use strict';
require('../i18n').setLanguage('ru');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { adapterCommands, makeTemp, readPublic043 } = require('./temp');
const { UpdateManager, inspectInstalled, helperHash } = require('../update-core');
const root = path.resolve(__dirname, '..');
const version = '26.1117.31558';
const nextVersion = '26.1120.50957';
const sha = value => createHash('sha256').update(value).digest('hex');
// Small invented editor with the supported call boundaries. No official bundle.
const original = `class Editor {
async resolve(t,r,i){r.title=Nut('native');r.iconPath='native-icon';await this.initializeWebview(r.webview,"panel",r.onDidDispose,()=>{this.onPanelReady(r)}),i!=null&&(async()=>{let u=new Map;r.title=Nut(u.get(i))})()}
async handleMessage(t,r){switch(r.type){case"ready":case"request-app-server-state":break;case"navigate-in-new-editor-tab":{let n=gq(r.path);return n}}}
async createNewPanel(){let t=gq("/extension/panel/new"),r=1;return t}
services(t){return {appServerManagers:this.hostedManager}}
startup(){return {startup:{reach:l=>n.handleStartupPhase(l)}}}
async initializeWebview(t){t.html=await I$(this.extensionUri,t,this.webviewMetaTags(t)),s.start()}
};module.exports=Editor;`;


async function fixture(t, content = original) {
  const folder = await makeTemp('new-profile-');
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const helper = path.join(folder, 'helper');
  for (const file of ['scripts/native_adapter.py', 'scripts/renderer_adapter.py', 'native-bridge.cjs']) {
    const dest = path.join(helper, file); await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(path.join(root, file), dest);
  }
  const patched = execFileSync('python3', ['-B', '-c', 'import sys;sys.path.insert(0,sys.argv[1]);from native_adapter import patch_native;sys.stdout.buffer.write(patch_native(sys.stdin.buffer.read(),sys.argv[2]))', path.join(root, 'scripts'), version], { input: original });
  const profile = { version, platform: 'darwin-arm64', attachVerified: true, managedInstallVerified: false, packageRestoreVerified: false, tabsVerified: false,
    renderer: null, rendererStrategy: 'unmodified-for-measurement', sourceSha256: sha(original), patchedSourceSha256: sha(patched) };
  await fs.writeFile(path.join(helper, 'compatibility.json'), JSON.stringify([profile]));
  await fs.mkdir(path.join(folder, 'out'));
  await fs.writeFile(path.join(folder, 'out/extension.js'), content);
  await fs.writeFile(path.join(folder, 'package.json'), JSON.stringify({ publisher: 'OpenAI', name: 'chatgpt', version }));
  const { execute, attach, inspect, refuse } = adapterCommands(folder, helper);
  const command = (...args) => args.length ? execute(...args) : attach();
  return { folder, helper, profile, patched, command, inspect, refuse };
}

test('pending profile cannot apply; synthetic reviewed fixture checks, reapplies and restores without renderer writes', async t => {
  const f = await fixture(t);
  f.profile.attachVerified = false;
  await fs.writeFile(path.join(f.helper, 'compatibility.json'), JSON.stringify([f.profile]));
  assert.notEqual(f.refuse().status, 0);
  assert.equal(await fs.readFile(path.join(f.folder, 'out/extension.js'), 'utf8'), original);
  assert.equal(JSON.parse(f.command('--check')).tabsVerified, false);
  assert.notEqual(f.refuse('--runtime-candidate').status, 0, 'No shipped runtime bypass flag exists');
  // Only invented fixture bytes are marked reviewed to exercise the transaction.
  f.profile.attachVerified = true;
  await fs.writeFile(path.join(f.helper, 'compatibility.json'), JSON.stringify([f.profile]));
  f.command();
  const patched = await fs.readFile(path.join(f.folder, 'out/extension.js'));
  assert.deepEqual(patched, f.patched);
  assert.equal(JSON.parse(f.command('--check')).upToDate, true);
  assert.equal(JSON.parse(f.command('--check')).rendererFixInstalled, false);
  execFileSync(process.execPath, ['--check', path.join(f.folder, 'out/extension.js')]);
  const text = patched.toString();
  assert.ok(text.indexOf('r.iconPath=') < text.indexOf('.attach(this,r,t.uri,i)'));
  assert.match(text, /\.nativeTitle\(this,r,Nut\(u.get\(i\)\)\)/);
  assert.equal((text.match(/\.freshPanelUri\(/g) || []).length, 2);
  f.command();
  assert.deepEqual(await fs.readFile(path.join(f.folder, 'out/extension.js')), patched);
  f.command('--restore');
  assert.equal(await fs.readFile(path.join(f.folder, 'out/extension.js'), 'utf8'), original);
  assert.deepEqual(await fs.readdir(path.join(f.folder, 'out')), ['extension.js']);
});

test('changed original, duplicate anchors, renderer backups and changed installed bridge fail closed', async t => {
  for (const content of [original + '// tamper', original.replace('s.start()', 's.start();s.start()')]) {
    const f = await fixture(t, content);
    assert.notEqual(f.refuse().status, 0);
    assert.equal(await fs.readFile(path.join(f.folder, 'out/extension.js'), 'utf8'), content);
  }
  const f = await fixture(t);
  await fs.writeFile(path.join(f.folder, 'out/session-tabs-renderer-original.js'), 'foreign');
  assert.notEqual(f.refuse().status, 0);
  await fs.unlink(path.join(f.folder, 'out/session-tabs-renderer-original.js'));
  f.command();
  await fs.appendFile(path.join(f.folder, 'out/session-tabs-native.cjs'), '// external');
  const bytes = await fs.readFile(path.join(f.folder, 'out/extension.js'));
  assert.notEqual(f.refuse('--restore').status, 0);
  assert.deepEqual(await fs.readFile(path.join(f.folder, 'out/extension.js')), bytes);
  assert.notEqual(f.refuse('--check', '--restore').status, 0);
});

test('all eight new anchors are unique requirements even when caller supplies an otherwise matching digest', () => {
  const script = `import sys;sys.path.insert(0,sys.argv[1]);from native_adapter import patch_native
source=sys.stdin.buffer.read()
for token in [b'await this.initializeWebview(r.webview',b'async handleMessage(t,r)',b'async createNewPanel()',b'case"navigate-in-new-editor-tab"',b'startup:{reach:l',b't.html=await I$',b'r.title=Nut(u.get(i))',b'appServerManagers:this.hostedManager']:
    try:patch_native(source.replace(token,b'BROKEN',1),sys.argv[2])
    except ValueError:pass
    else:raise AssertionError('Missing anchor accepted')
try:patch_native(source+source,sys.argv[2])
except ValueError:pass
else:raise AssertionError('Duplicate anchors accepted')
print('9 negative structure checks')`;
  const result = execFileSync('python3', ['-B', '-c', script, path.join(root, 'scripts'), version], { input: original, encoding: 'utf8' });
  assert.match(result, /9 negative/);
});

test('pending runtime profile cannot install or restore through UpdateManager and is not healthy', async t => {
  const folder = await makeTemp('pending-manager-');
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  let touched = false;
  const profile = { version, platform: 'darwin-arm64', runtimeVerified: true };
  const storage = path.join(folder, 'updates');
  const manager = new UpdateManager({ storage, helper: root, profiles: [profile],
    getInstalledVersion: async () => null, recoveryApproval: { get: () => undefined, save: () => {} }, verifyCandidate: async () => { touched = true; }, prepare: async () => { touched = true; },
    download: async () => { touched = true; }, probe: async () => { touched = true; },
    install: async () => { touched = true; }, confirmInstall: async () => { touched = true; } });
  await assert.rejects(manager.run(version), /Встроенная установка/);
  assert.equal(touched, false);
  const bytes = Buffer.from('candidate'); const hash = sha(bytes);
  await fs.writeFile(path.join(storage, hash + '.vsix'), bytes);
  const helper = await helperHash(root);
  await fs.writeFile(manager.receiptFile(helper), JSON.stringify({ sha256: hash, version, helper }));
  assert.equal(await manager.recovery(), undefined);
  await assert.rejects(manager.restore(), /резервной версии нет/);
  await fs.writeFile(path.join(folder, 'package.json'), JSON.stringify({ publisher: 'openai', name: 'chatgpt', version }));
  assert.equal((await inspectInstalled(folder, [profile], root)).status, 'changed', 'Missing native files cannot become informational pending status');
  assert.equal(touched, false);
});

test('pending package preparation stops before file reads and read-only check leaves no adapter files', async t => {
  const script = `import sys;sys.path.insert(0,sys.argv[1]);from update_package import prepare
try:prepare('/nonexistent-official.vsix','/nonexistent-destination','/nonexistent-helper',{'runtimeVerified':True})
except ValueError as e:assert 'Built-in installation has not been verified' in str(e)
else:raise AssertionError('Pending package accepted')
print('blocked before IO')`;
  assert.match(execFileSync('python3', ['-B', '-c', script, path.join(root, 'scripts')], { encoding: 'utf8' }), /blocked before IO/);
  const f = await fixture(t);
  f.command('--check');
  assert.deepEqual(await fs.readdir(path.join(f.folder, 'out')), ['extension.js']);
  assert.equal(await fs.readFile(path.join(f.folder, 'out/extension.js'), 'utf8'), original);
});

test('attachment preflight approves exact planned bridge and manifest bytes', async t => {
  const f = await fixture(t);
  const preflight = f.inspect();
  await fs.appendFile(path.join(f.helper, 'native-bridge.cjs'), '// changed before confirmation');
  assert.notEqual(f.refuse('--attach', preflight.token).status, 0);
  assert.deepEqual(await fs.readdir(path.join(f.folder, 'out')), ['extension.js']);
  assert.equal(await fs.readFile(path.join(f.folder, 'out/extension.js'), 'utf8'), original);
});

test('failed atomic transaction restores previous bytes without retaining a half-applied native editor', async t => {
  const folder = await makeTemp('atomic-rollback-');
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const script = `import sys;from pathlib import Path
sys.path.insert(0,sys.argv[1]);import renderer_adapter as a
root=Path(sys.argv[2]);x=root/'native';y=root/'bridge';x.write_bytes(b'original');y.write_bytes(b'old bridge')
real=a._atomic_write;calls=0
def fail_second(file,value,mode=0o644):
    global calls
    calls+=1
    if calls==2:raise OSError('synthetic disk error')
    return real(file,value,mode)
a._atomic_write=fail_second
try:a.transact({x:b'patched',y:b'new bridge'})
except OSError:pass
else:raise AssertionError('Failure not raised')
assert x.read_bytes()==b'original' and y.read_bytes()==b'old bridge'
assert sorted(p.name for p in root.iterdir())==['bridge','native']
print('rollback restored bytes')`;
  assert.match(execFileSync('python3', ['-B', '-c', script, path.join(root, 'scripts'), folder], { encoding: 'utf8' }), /rollback restored bytes/);
});


test('26.1117 permits checked attachment, installation and recovery without claiming live tab acceptance', async () => {
  const profiles = JSON.parse(await fs.readFile(path.join(root, 'compatibility.json'), 'utf8'));
  const candidate = profiles.find(profile => profile.version === version);
  assert.equal(candidate.tabsVerified, false);
  assert.equal(candidate.attachVerified, true);
  assert.equal(candidate.managedInstallVerified, true);
  assert.equal(candidate.packageRestoreVerified, true);
  assert.equal(candidate.runtimeVerified, undefined);
  assert.equal(candidate.runtimeVerificationScope, undefined);
  assert.equal(candidate.liveTurnVerified, false);
  assert.equal(candidate.backgroundReadyBeforeSelectionVerified, false);
  assert.equal(candidate.preview, true);
  assert.equal(candidate.renderer, null);
  const launcher = await fs.readFile(path.join(root, 'update-ui.js'), 'utf8');
  assert.doesNotMatch(launcher, /use-inmemory-secretstorage|runtime-candidate/);
});

test('26.1120 permits checked attachment, installation and recovery without claiming live tab acceptance', () => {
  const profile = require('../compatibility.json').find(profile => profile.version === nextVersion);
  assert.equal(profile.platform, 'darwin-arm64');
  assert.equal(profile.attachVerified, true);
  assert.equal(profile.managedInstallVerified, true);
  assert.equal(profile.packageRestoreVerified, true);
  for (const key of ['tabsVerified', 'liveTurnVerified', 'backgroundReadyBeforeSelectionVerified']) {
    assert.equal(profile[key], false, key);
  }
  assert.equal(profile.renderer, null);
  assert.equal(profile.preview, true);
  assert.equal(profile.runtimeVerified, undefined);
});

for (const variant of ['exact', 'native', 'bridge', 'backup', 'missing', 'renderer', 'renderer-backup',
  'renderer-revision', 'renderer-extra-field', 'manifest-extra-field', 'original']) {
  test(`pending health checks all applicable files before ${variant} status; installation gates remain closed`, async t => {
    const f = await fixture(t);
    f.command(); // Only the invented reviewed fixture is patched.
    f.profile.tabsVerified = false;
    const renderer = 'synthetic renderer', savedRenderer = 'synthetic original renderer';
    f.profile.renderer = { path: 'webview/assets/test.js', patchedSha256: sha(renderer), originalSha256: sha(savedRenderer) };
    await fs.mkdir(path.join(f.folder, 'webview/assets'), { recursive: true });
    await fs.writeFile(path.join(f.folder, 'webview/assets/test.js'), renderer);
    await fs.writeFile(path.join(f.folder, 'out/session-tabs-renderer-original.js'), savedRenderer);
    const manifest = path.join(f.folder, 'out/session-tabs-backup.json');
    const tracked = JSON.parse(await fs.readFile(manifest, 'utf8'));
    tracked.renderer = { ...f.profile.renderer, backupPath: 'out/session-tabs-renderer-original.js', revision: 'css-preload-native-imports-v2' };
    if (variant === 'renderer-revision') delete tracked.renderer.revision;
    if (variant === 'renderer-extra-field') tracked.renderer.extra = true;
    if (variant === 'manifest-extra-field') tracked.extra = true;
    await fs.writeFile(manifest, JSON.stringify(tracked));

    const corrupt = { native: 'out/extension.js', bridge: 'out/session-tabs-native.cjs', backup: 'out/extension.js.before-session-tabs', renderer: 'webview/assets/test.js', 'renderer-backup': 'out/session-tabs-renderer-original.js' };
    if (corrupt[variant]) await fs.appendFile(path.join(f.folder, corrupt[variant]), 'changed');
    if (variant === 'missing') await fs.unlink(path.join(f.folder, 'out/session-tabs-native.cjs'));
    if (variant === 'original') await fs.writeFile(path.join(f.folder, 'out/extension.js'), original);
    const expected = variant === 'exact' ? 'tabs-unverified' : 'changed';
    assert.equal((await inspectInstalled(f.folder, [f.profile], root)).status, expected);
    let touched = false;
    const forbidden = async () => { touched = true; };
    const manager = new UpdateManager({ storage: path.join(f.folder, 'updates'), helper: root, profiles: [f.profile],
      getInstalledVersion: async () => null, recoveryApproval: { get: () => undefined, save: () => {} }, verifyCandidate: forbidden, prepare: forbidden, download: forbidden, probe: forbidden, install: forbidden, confirmInstall: forbidden });
    await assert.rejects(manager.run(version), /Встроенная установка/);
    await assert.rejects(manager.restore(), /резервной версии нет/);
    assert.equal(touched, false, 'Diagnostic state cannot allow any preparation, download, probe, installation or consent');
  });
}

const genuineNew = process.env.CST_GENUINE_CODEX_VSIX;
const genuineNext = process.env.CST_GENUINE_261120_CODEX_VSIX;
const genuineOld = process.env.CST_GENUINE_OLD_CODEX_VSIX;
const oldCompanion = process.env.CST_PUBLIC_043_VSIX;
const releaseCompanion = process.env.CST_PUBLIC_RELEASE_VSIX;
const outputFiles = ['extension.js', 'extension.js.before-session-tabs', 'session-tabs-backup.json', 'session-tabs-native.cjs'];

function zipMember(archive, member) {
  if (Buffer.isBuffer(archive)) {
    return execFileSync('python3', ['-B', '-c',
      'import io,sys,zipfile; sys.stdout.buffer.write(zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())).read(sys.argv[1]))',
      member], { input: archive });
  }
  return execFileSync('python3', ['-B', '-c',
    'import sys,zipfile; sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]))',
    archive, member], { maxBuffer: 20 * 1024 * 1024 });
}

async function genuineFixture(t, realVersion, bundle, member, verifyArchive = false) {
  const directory = await makeTemp('genuine-codex-');
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const profile = require('../compatibility.json').find(item => item.version === realVersion);
  if (verifyArchive) {
    const checksum = createHash('sha256');
    for await (const chunk of createReadStream(bundle)) checksum.update(chunk);
    assert.equal(checksum.digest('hex'), profile.vsixSha256, 'Use the exact reviewed official archive');
  }
  const source = zipMember(bundle, member);
  assert.equal(sha(source), profile.sourceSha256, 'The archived bytes are an exact genuine native file');
  await fs.mkdir(path.join(directory, 'out'));
  await fs.writeFile(path.join(directory, 'out/extension.js'), source);
  const pkg = JSON.parse(zipMember(bundle, 'extension/package.json'));
  assert.equal(pkg.version, realVersion);
  assert.equal(pkg.publisher.toLowerCase(), 'openai');
  assert.equal(pkg.name, 'chatgpt');
  await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify(pkg));
  if (profile.renderer) {
    const target = path.join(directory, profile.renderer.path);
    const original = zipMember(bundle, 'extension/' + profile.renderer.path);
    assert.equal(sha(original), profile.renderer.originalSha256);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, original);
  }
  const actualMac = process.platform === 'darwin' && process.arch === 'arm64';
  return { directory, profile, source, helper: root, actualMac, ...adapterCommands(directory, root, actualMac) };
}

async function packagedHelper(f, archive) {
  const helper = path.join(f.directory, 'packaged-helper');
  await fs.mkdir(path.join(helper, 'scripts'), { recursive: true });
  for (const name of ['scripts/native_adapter.py', 'scripts/renderer_adapter.py', 'native-bridge.cjs', 'compatibility.json']) {
    const contents = zipMember(archive, 'extension/' + name);
    assert.deepEqual(contents, await fs.readFile(path.join(root, name)));
    await fs.writeFile(path.join(helper, name), contents);
  }
  const pkg = JSON.parse(zipMember(archive, 'extension/package.json'));
  assert.equal(pkg.publisher + '.' + pkg.name, 'kasiaalena.codex-session-tabs');
  assert.equal(pkg.version, '0.4.5');
  return { ...f, helper, ...adapterCommands(f.directory, helper, f.actualMac) };
}

async function checkExactAttachment(f) {
  const out = path.join(f.directory, 'out');
  const file = name => path.join(out, name);
  const first = f.inspect();
  assert.equal(first.status, 'original');
  assert.deepEqual(await fs.readdir(out), ['extension.js']);
  assert.notEqual(f.refuse('--attach', 'incorrect token').status, 0);
  assert.deepEqual(await fs.readdir(out), ['extension.js']);
  const packageFile = path.join(f.directory, 'package.json');
  const packageBytes = await fs.readFile(packageFile);
  await fs.appendFile(packageFile, ' ');
  assert.notEqual(f.refuse('--attach', first.token).status, 0);
  assert.deepEqual(await fs.readdir(out), ['extension.js']);
  await fs.writeFile(packageFile, packageBytes);
  const failedWrite = `import sys;from pathlib import Path
sys.path.insert(0,sys.argv[1]);import native_adapter as native;import renderer_adapter as renderer
native.platform.system=lambda:'Darwin';native.platform.machine=lambda:'arm64'
write=renderer._atomic_write
def fail_native(file, data, mode):
  if file.name=='extension.js':raise OSError('simulated native write failure')
  return write(file,data,mode)
renderer._atomic_write=fail_native
profile=native.profile_for(native.ROOT,sys.argv[3])
try:native.attach(Path(sys.argv[2]),profile,expected_token=sys.argv[4])
except OSError:pass
else:raise AssertionError('Injected write failure did not stop attachment')`;
  execFileSync('python3', ['-B', '-c', failedWrite, path.join(f.helper, 'scripts'), f.directory, f.profile.version, first.token]);
  assert.deepEqual(await fs.readdir(out), ['extension.js']);
  assert.deepEqual(await fs.readFile(file('extension.js')), f.source);
  const apply = JSON.parse(f.execute('--attach', first.token));
  assert.equal(apply.status, 'original');
  const patched = await fs.readFile(file('extension.js'));
  assert.equal(sha(patched), f.profile.patchedSourceSha256);
  // These aliases are taken from each exact official bundle's RPC definition,
  // independently of the adapter. The other version's alias can still parse as JavaScript.
  const [rpcTarget, rpcImplementation] = f.profile.version === nextVersion ? ['de', 'hO'] : ['ce', 'oO'];
  const officialSource = f.source.toString('utf8');
  assert.ok(officialSource.includes(`${rpcTarget}=${rpcImplementation}})`));
  assert.match(officialSource, new RegExp(`instanceof ${rpcImplementation}\\?"rpc-target"`));
  const wrapper = `appServerManagers:require("./session-tabs-native.cjs").hostedManagers(this.hostedManager,t,${rpcTarget})`;
  assert.equal(patched.toString('utf8').split(wrapper).length - 1, 1,
    'The hosted manager wrapper must extend the official version’s actual RpcTarget');
  execFileSync(process.execPath, ['--check', file('extension.js')]);
  assert.deepEqual(await fs.readFile(file('extension.js.before-session-tabs')), f.source);
  const snapshot = () => Promise.all(outputFiles.map(async name => {
    const st = await fs.stat(file(name), { bigint: true });
    return [sha(await fs.readFile(file(name))), st.ino, st.mode, st.mtimeNs];
  }));
  const before = await snapshot();
  const attached = f.inspect();
  assert.equal(attached.status, 'attached');
  assert.equal(JSON.parse(f.execute('--attach', attached.token)).status, 'attached');
  assert.deepEqual(await snapshot(), before);
  for (const name of outputFiles.slice(1)) {
    const bytes = await fs.readFile(file(name));
    await fs.unlink(file(name));
    assert.notEqual(f.refuse('--inspect-attachment').status, 0);
    assert.notEqual(f.refuse('--attach', attached.token).status, 0);
    await fs.writeFile(file(name), 'damaged');
    assert.notEqual(f.refuse('--inspect-attachment').status, 0);
    assert.notEqual(f.refuse('--attach', attached.token).status, 0);
    assert.notEqual(f.refuse('--restore').status, 0);
    assert.equal(await fs.readFile(file(name), 'utf8'), 'damaged');
    assert.equal(sha(await fs.readFile(file('extension.js'))), f.profile.patchedSourceSha256);
    await fs.writeFile(file(name), bytes);
  }
  f.execute('--restore');
  assert.deepEqual(await fs.readdir(out), ['extension.js']);
  assert.deepEqual(await fs.readFile(file('extension.js')), f.source);
}

test('exact Codex 26.1117 attachment checks, applies once, refuses damaged state and restores genuine bytes', async t => {
  if (!genuineNew) return t.skip('Set CST_GENUINE_CODEX_VSIX to run the exact-file release check.');
  const f = await genuineFixture(t, version, genuineNew, process.env.CST_GENUINE_CODEX_MEMBER || 'extension/out/extension.js');
  await checkExactAttachment(f);
});

test('the public 0.4.5 VSIX attaches to exact Codex 26.1120 and restores the original', async t => {
  if (!genuineNext || !releaseCompanion) return t.skip('Set CST_GENUINE_261120_CODEX_VSIX and CST_PUBLIC_RELEASE_VSIX to run the exact-package release check.');
  const f = await genuineFixture(t, nextVersion, genuineNext, 'extension/out/extension.js', true);
  const exact = await packagedHelper(f, await fs.readFile(releaseCompanion));
  await checkExactAttachment(exact);
});

test('exact old and new Codex files produce distinct localized health states without activating Codex', async t => {
  if (!genuineOld || !genuineNext || !releaseCompanion) return t.skip('Supply both genuine archives and the exact public candidate.');
  const { setLanguage, t: message } = require('../i18n');
  const helperArchive = await fs.readFile(releaseCompanion);
  for (const name of ['update-core.js', 'translations/en.json', 'translations/ru.json']) {
    assert.deepEqual(zipMember(helperArchive, 'extension/' + name), await fs.readFile(path.join(root, name)));
  }
  const old = await genuineFixture(t, '26.1021.22027', genuineOld, 'extension/out/extension.js', true);
  const recent = await genuineFixture(t, nextVersion, genuineNext, 'extension/out/extension.js', true);
  const profiles = [old.profile, recent.profile];
  const capture = async folder => inspectInstalled(folder, profiles, root);
  try {
    for (const language of ['en', 'ru']) {
      setLanguage(language);
      assert.deepEqual(await capture(undefined), { status: 'missing', message: message('health.missing') });
      for (const fixture of [old, recent]) {
        assert.deepEqual(await capture(fixture.directory), {
          status: 'adapter-missing', version: fixture.profile.version, message: message('health.adapterMissing'),
        });
        fixture.attach();
      }
      assert.deepEqual(await capture(old.directory), {
        status: 'ready', version: old.profile.version, integrity: true,
        message: message('health.ready', { version: old.profile.version }),
      });
      assert.deepEqual(await capture(recent.directory), {
        status: 'tabs-unverified', version: recent.profile.version, integrity: true,
        message: message('health.tabsUnverified', { version: recent.profile.version }),
      });
      const manifestPath = path.join(recent.directory, 'package.json');
      const manifest = await fs.readFile(manifestPath);
      await fs.writeFile(manifestPath, JSON.stringify({ ...JSON.parse(manifest), version: '99.0.0' }));
      assert.deepEqual(await capture(recent.directory), {
        status: 'unsupported', version: '99.0.0', message: message('health.unsupported', { version: '99.0.0' }),
      });
      await fs.writeFile(manifestPath, manifest);
      for (const fixture of [old, recent]) {
        fixture.execute('--restore');
        assert.equal((await capture(fixture.directory)).status, 'adapter-missing');
      }
    }
  } finally {
    setLanguage('ru');
  }
});

test('disabling attachment for the 26.1120 fixture refuses to write the genuine file', async t => {
  if (!genuineNext) return t.skip('Set CST_GENUINE_261120_CODEX_VSIX to run the exact-file gate check.');
  const f = await genuineFixture(t, nextVersion, genuineNext, 'extension/out/extension.js', true);
  const fixtureHelper = path.join(f.directory, 'disabled-helper');
  await fs.mkdir(path.join(fixtureHelper, 'scripts'), { recursive: true });
  for (const name of ['scripts/native_adapter.py', 'scripts/renderer_adapter.py', 'native-bridge.cjs']) {
    await fs.copyFile(path.join(root, name), path.join(fixtureHelper, name));
  }
  await fs.writeFile(path.join(fixtureHelper, 'compatibility.json'), JSON.stringify([{ ...f.profile, attachVerified: false }]));
  Object.assign(f, adapterCommands(f.directory, fixtureHelper, f.actualMac));
  assert.match(f.refuse('--inspect-attachment').stderr, /Attachment has not been verified/);
  assert.match(f.refuse('--attach', 'not-a-token').stderr, /Attachment has not been verified/);
  assert.equal(JSON.parse(f.execute('--check')).alreadyInstalled, false);
  assert.deepEqual(await fs.readdir(path.join(f.directory, 'out')), ['extension.js']);
  assert.deepEqual(await fs.readFile(path.join(f.directory, 'out/extension.js')), f.source);
});

test('exact public 0.4.3 adapter refreshes its known bridge and keeps the old Codex and renderer bytes', async t => {
  if (!genuineOld || !oldCompanion) return t.skip('Set CST_GENUINE_OLD_CODEX_VSIX and CST_PUBLIC_043_VSIX to run the old attachment release check.');
  const f = await genuineFixture(t, '26.1021.22027', genuineOld, 'extension/out/extension.js');
  const oldArchive = readPublic043(oldCompanion);
  const oldBridge = zipMember(oldArchive, 'extension/native-bridge.cjs');
  assert.deepEqual(f.profile.previousAttachmentBridgeSha256s, [sha(oldBridge)]);
  const out = path.join(f.directory, 'out');
  const manifestFile = path.join(out, 'session-tabs-backup.json');
  const bridgeFile = path.join(out, 'session-tabs-native.cjs');
  const oldHelper = path.join(f.directory, 'helper-043');
  for (const name of ['scripts/native_adapter.py', 'scripts/renderer_adapter.py', 'native-bridge.cjs', 'compatibility.json']) {
    const folder = path.join(oldHelper, name);
    await fs.mkdir(path.dirname(folder), { recursive: true });
    await fs.writeFile(folder, zipMember(oldArchive, 'extension/' + name));
  }
  const attachWithPublic043 = () =>
    execFileSync('python3', ['-B', path.join(oldHelper, 'scripts/native_adapter.py'), '--extension-dir', f.directory]);
  attachWithPublic043();
  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
  assert.equal(manifest.bridgeSha256, sha(oldBridge));
  assert.deepEqual(await fs.readFile(bridgeFile), oldBridge);
  assert.equal((await inspectInstalled(f.directory, [f.profile], root)).status, 'previous-attachment');
  f.execute('--restore');
  assert.deepEqual(await fs.readdir(out), ['extension.js']);
  assert.deepEqual(await fs.readFile(path.join(out, 'extension.js')), f.source);
  assert.equal(sha(await fs.readFile(path.join(f.directory, f.profile.renderer.path))), f.profile.renderer.originalSha256);
  attachWithPublic043();
  const preflight = f.inspect();
  assert.equal(preflight.status, 'previous');
  const originalBackup = await fs.readFile(path.join(out, 'extension.js.before-session-tabs'));
  const renderer = path.join(f.directory, f.profile.renderer.path);
  const timestamp = (await fs.stat(renderer, { bigint: true })).mtimeNs;
  f.execute('--attach', preflight.token);
  assert.equal((await inspectInstalled(f.directory, [f.profile], root)).status, 'ready');
  assert.equal(f.inspect().status, 'attached');
  assert.deepEqual(await fs.readFile(path.join(out, 'extension.js.before-session-tabs')), originalBackup);
  assert.equal((await fs.stat(renderer, { bigint: true })).mtimeNs, timestamp);
  assert.equal(sha(await fs.readFile(renderer)), f.profile.renderer.patchedSha256);
});

'use strict';
require('../i18n').setLanguage('ru');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { makeTemp } = require('./temp');
const { UpdateManager, inspectInstalled, helperHash } = require('../update-core');
const root = path.resolve(__dirname, '..');
const version = '26.1117.31558';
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
  const profile = { version, platform: 'darwin-arm64', runtimeVerified: true,
    renderer: null, rendererStrategy: 'unmodified-for-measurement', sourceSha256: sha(original), patchedSourceSha256: sha(patched) };
  await fs.writeFile(path.join(helper, 'compatibility.json'), JSON.stringify([profile]));
  await fs.mkdir(path.join(folder, 'out'));
  await fs.writeFile(path.join(folder, 'out/extension.js'), content);
  await fs.writeFile(path.join(folder, 'package.json'), JSON.stringify({ publisher: 'OpenAI', name: 'chatgpt', version }));
  const command = (...args) => execFileSync('python3', ['-B', path.join(helper, 'scripts/native_adapter.py'), '--extension-dir', folder, ...args], { encoding: 'utf8' });
  const refuse = (...args) => spawnSync('python3', ['-B', path.join(helper, 'scripts/native_adapter.py'), '--extension-dir', folder, ...args], { encoding: 'utf8' });
  return { folder, helper, profile, patched, command, refuse };
}

test('pending profile cannot apply; synthetic reviewed fixture checks, reapplies and restores without renderer writes', async t => {
  const f = await fixture(t);
  f.profile.runtimeVerified = false;
  await fs.writeFile(path.join(f.helper, 'compatibility.json'), JSON.stringify([f.profile]));
  assert.notEqual(f.refuse().status, 0);
  assert.equal(await fs.readFile(path.join(f.folder, 'out/extension.js'), 'utf8'), original);
  assert.equal(JSON.parse(f.command('--check')).runtimeVerified, false);
  assert.notEqual(f.refuse('--runtime-candidate').status, 0, 'No shipped runtime bypass flag exists');
  // Only invented fixture bytes are marked reviewed to exercise the transaction.
  f.profile.runtimeVerified = true;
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
  const profile = { version, platform: 'darwin-arm64', runtimeVerified: false };
  const manager = new UpdateManager({ storage: folder, helper: root, profiles: [profile],
    verifyCandidate: async () => { touched = true; }, prepare: async () => { touched = true; },
    download: async () => { touched = true; }, probe: async () => { touched = true; },
    install: async () => { touched = true; }, confirmInstall: async () => { touched = true; } });
  await assert.rejects(manager.run(version), /изолированной проверки/);
  assert.equal(touched, false);
  const bytes = Buffer.from('candidate'); const hash = sha(bytes);
  await fs.writeFile(path.join(folder, hash + '.vsix'), bytes);
  await fs.writeFile(manager.receiptPath, JSON.stringify({ sha256: hash, version, helper: await helperHash(root) }));
  assert.equal(await manager.recovery(), undefined);
  await assert.rejects(manager.restore(), /резервной версии нет/);
  await fs.writeFile(path.join(folder, 'package.json'), JSON.stringify({ publisher: 'openai', name: 'chatgpt', version }));
  assert.equal((await inspectInstalled(folder, [profile], root)).status, 'changed', 'Missing native files cannot become informational pending status');
  assert.equal(touched, false);
});

test('pending package preparation stops before file reads and read-only check leaves no adapter files', async t => {
  const script = `import sys;sys.path.insert(0,sys.argv[1]);from update_package import prepare
try:prepare('/nonexistent-official.vsix','/nonexistent-destination','/nonexistent-helper',{'runtimeVerified':False})
except ValueError as e:assert 'isolated runtime measurement' in str(e)
else:raise AssertionError('Pending package accepted')
print('blocked before IO')`;
  assert.match(execFileSync('python3', ['-B', '-c', script, path.join(root, 'scripts')], { encoding: 'utf8' }), /blocked before IO/);
  const f = await fixture(t);
  f.command('--check');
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


test('the new public profile stays pending until the exact public artifact is checked', async () => {
  const profiles = JSON.parse(await fs.readFile(path.join(root, 'compatibility.json'), 'utf8'));
  const candidate = profiles.find(profile => profile.version === version);
  assert.equal(candidate.runtimeVerified, false);
  assert.equal(candidate.runtimeVerificationScope, undefined);
  assert.equal(candidate.liveTurnVerified, false);
  assert.equal(candidate.backgroundReadyBeforeSelectionVerified, false);
  assert.equal(candidate.preview, true);
  assert.equal(candidate.renderer, null);
  const launcher = await fs.readFile(path.join(root, 'update-ui.js'), 'utf8');
  assert.doesNotMatch(launcher, /use-inmemory-secretstorage|runtime-candidate/);
});

for (const variant of ['exact', 'native', 'bridge', 'backup', 'missing', 'renderer', 'renderer-backup', 'original']) {
  test(`pending health checks all applicable files before ${variant} status; installation gates remain closed`, async t => {
    const f = await fixture(t);
    f.command(); // Only the invented reviewed fixture is patched.
    f.profile.runtimeVerified = false;
    const renderer = 'synthetic renderer', savedRenderer = 'synthetic original renderer';
    f.profile.renderer = { path: 'webview/test.js', patchedSha256: sha(renderer), originalSha256: sha(savedRenderer) };
    await fs.mkdir(path.join(f.folder, 'webview'));
    await fs.writeFile(path.join(f.folder, 'webview/test.js'), renderer);
    await fs.writeFile(path.join(f.folder, 'out/session-tabs-renderer-original.js'), savedRenderer);
    const corrupt = { native: 'out/extension.js', bridge: 'out/session-tabs-native.cjs', backup: 'out/extension.js.before-session-tabs', renderer: 'webview/test.js', 'renderer-backup': 'out/session-tabs-renderer-original.js' };
    if (corrupt[variant]) await fs.appendFile(path.join(f.folder, corrupt[variant]), 'changed');
    if (variant === 'missing') await fs.unlink(path.join(f.folder, 'out/session-tabs-native.cjs'));
    if (variant === 'original') await fs.writeFile(path.join(f.folder, 'out/extension.js'), original);
    const expected = variant === 'exact' ? 'runtime-unverified' : variant === 'original' ? 'adapter-missing' : 'changed';
    assert.equal((await inspectInstalled(f.folder, [f.profile], root)).status, expected);
    let touched = false;
    const forbidden = async () => { touched = true; };
    const manager = new UpdateManager({ storage: path.join(f.folder, 'updates'), helper: root, profiles: [f.profile],
      verifyCandidate: forbidden, prepare: forbidden, download: forbidden, probe: forbidden, install: forbidden, confirmInstall: forbidden });
    await assert.rejects(manager.run(version), /изолированной проверки/);
    await assert.rejects(manager.restore(), /резервной версии нет/);
    assert.equal(touched, false, 'Diagnostic state cannot allow any preparation, download, probe, installation or consent');
  });
}

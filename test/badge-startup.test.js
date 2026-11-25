'use strict';
require('../i18n').setLanguage('ru');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const { Titles } = require('../titles');
const { makeTemp } = require('./temp');

test('a never-resolving icon provider cannot block title attachment or basic tab controls', async () => {
  let label = 'Codex';
  const titles = new Titles({ globalState: { get: (_key, fallback) => fallback, update: async () => {} } },
    async () => [], () => {}, { appendLine() {} }, { iconsReady: new Promise(() => {}) });
  const binding = { key: 'artificial-new', getTitle: () => label, setTitle: value => { label = value; } };
  const result = await Promise.race([titles.attach(binding), new Promise((_, reject) => setTimeout(() => reject(Error('Icon promise blocked attachment')), 200))]);
  assert.equal(result.id, undefined);
  assert.equal(titles.bindings.size, 1);
  assert.equal(label, 'Новый диалог 1');
});

async function loadBadges(vscode, platform = 'darwin') {
  const module = { exports: {} };
  vm.runInNewContext(await fs.readFile(path.join(__dirname, '../badges.js'), 'utf8'), { module, Buffer, process: { platform }, require: name => name === 'vscode' ? vscode : require(name) });
  return module.exports.prepareBadges;
}
const uri = (scheme, fsPath, authority = '') => ({ scheme, fsPath, authority });
const Uri = {
  file: fsPath => uri('file', fsPath),
  joinPath: (parent, ...parts) => uri(parent.scheme, path.join(parent.fsPath, ...parts), parent.authority),
};

test('local virtual user-data badges use the actual file provider and write usable SVG files', async t => {
  const root = await makeTemp('badge-fs-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const vendor = path.join(root, 'vendor');
  await fs.mkdir(path.join(vendor, 'resources'), { recursive: true });
  for (const file of ['blossom-black.svg', 'blossom-white.svg']) await fs.writeFile(path.join(vendor, 'resources', file), '<svg><path/></svg>');
  const schemes = [];
  const prepare = await loadBadges({ Uri, env: {}, extensions: { getExtension: () => ({ extensionUri: uri('file', vendor) }) }, workspace: { fs: {
    createDirectory: async target => { schemes.push(target.scheme); assert.equal(target.scheme, 'file'); await fs.mkdir(target.fsPath, { recursive: true }); },
    readFile: async source => fs.readFile(source.fsPath),
    writeFile: async (target, bytes) => { schemes.push(target.scheme); await fs.writeFile(target.fsPath, bytes); },
  } } });
  const result = await prepare({ globalStorageUri: uri('vscode-userdata', path.join(root, 'storage')) });
  assert.ok(schemes.every(scheme => scheme === 'file'));
  for (const theme of ['light', 'dark']) {
    assert.equal(result[theme].scheme, 'file');
    assert.match(await fs.readFile(result[theme].fsPath, 'utf8'), /<circle/);
  }
});

test('nonlocal and authority-bearing storage URIs retain their provider and icon URI', async () => {
  for (const storage of [uri('vscode-remote', '/artificial/storage', 'ssh-remote+fake'), uri('vscode-userdata', '/artificial/storage', 'remote-authority'), uri('custom', '/artificial/storage')]) {
    const destinations = [];
    const prepare = await loadBadges({ Uri, env: {}, extensions: { getExtension: () => ({ extensionUri: uri('custom', '/artificial/vendor') }) }, workspace: { fs: {
      createDirectory: async target => destinations.push(target), readFile: async () => Buffer.from('<svg/>'), writeFile: async target => destinations.push(target),
    } } });
    const result = await prepare({ globalStorageUri: storage });
    assert.ok(destinations.every(target => target.scheme === storage.scheme && target.authority === storage.authority));
    assert.equal(result.light.scheme, storage.scheme); assert.equal(result.light.authority, storage.authority);
  }
});

test('a remote window does not remap an authority-free user-data URI to a local file', async () => {
  const destinations = [];
  const prepare = await loadBadges({ Uri, env: { remoteName: 'ssh-remote' }, extensions: { getExtension: () => ({ extensionUri: uri('custom', '/artificial/vendor') }) }, workspace: { fs: {
    createDirectory: async target => destinations.push(target), readFile: async () => Buffer.from('<svg/>'), writeFile: async target => destinations.push(target),
  } } });
  const result = await prepare({ globalStorageUri: uri('vscode-userdata', '/artificial/remote-storage') });
  assert.ok(destinations.every(target => target.scheme === 'vscode-userdata'));
  assert.equal(result.light.scheme, 'vscode-userdata');
});

test('non-Mac contexts preserve the virtual storage provider', async () => {
  const destinations = [];
  const prepare = await loadBadges({ Uri, env: {}, extensions: { getExtension: () => ({ extensionUri: uri('custom', '/artificial/vendor') }) }, workspace: { fs: {
    createDirectory: async target => destinations.push(target), readFile: async () => Buffer.from('<svg/>'), writeFile: async target => destinations.push(target),
  } } }, 'linux');
  const result = await prepare({ globalStorageUri: uri('vscode-userdata', '/artificial/nonmac-storage') });
  assert.ok(destinations.every(target => target.scheme === 'vscode-userdata'));
  assert.equal(result.light.scheme, 'vscode-userdata');
});

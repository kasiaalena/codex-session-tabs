'use strict';
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const assert = require('node:assert/strict');

function externalTempParent({ temporary = os.tmpdir(), project = path.resolve(__dirname, '..') } = {}) {
  const relative = path.relative(project, path.resolve(temporary));
  if (!relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))) {
    throw new Error('Test temporary files must be outside the project. Use the system TMPDIR.');
  }
  return temporary;
}

const makeTemp = prefix => fs.mkdtemp(path.join(externalTempParent(), prefix));
function adapterCommands(folder, helper = path.join(folder, 'helper'), nativePlatform = false) {
  const script = path.join(helper, 'scripts/native_adapter.py');
  const platform = nativePlatform ? ['-B', script] : ['-B', '-c',
    'import runpy, sys; from pathlib import Path; script = sys.argv.pop(1); sys.path.insert(0, str(Path(script).parent)); ' +
    'import native_adapter; native_adapter.platform.system = lambda: "Darwin"; native_adapter.platform.machine = lambda: "arm64"; ' +
    'runpy.run_path(script, run_name="__main__")', script];
  const command = [...platform, '--extension-dir', folder];
  const execute = (...args) => execFileSync('python3', [...command, ...args], { encoding: 'utf8' });
  const inspect = () => JSON.parse(execute('--inspect-attachment'));
  const attach = () => execute('--attach', inspect().token);
  const refuse = (...args) => spawnSync('python3', [...command, ...(args.length ? args : ['--inspect-attachment'])], { encoding: 'utf8' });
  return { execute, inspect, attach, refuse };
}

function readPublic043(file) {
  const bytes = readFileSync(file);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),
    '80c65901ed55c4d0eeaf1d96f123a86fd123c0c37e6ba9e3374e58e665839be8',
    'The archive must be the exact published public 0.4.3 VSIX');
  return bytes;
}

module.exports = { externalTempParent, makeTemp, adapterCommands, readPublic043 };

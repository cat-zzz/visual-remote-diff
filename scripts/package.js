'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  getBuildDay,
  ensureBuildDir,
  writeIgnoreFile,
} = require('./buildUtils');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const buildRoot = path.join(root, 'build');
const day = getBuildDay();
const outDir = ensureBuildDir(root, day);
const ignoreFile = path.join(root, '.vscodeignore.generated');

// Written before vsce starts; `vscode:prepublish` refreshes it during compile.
writeIgnoreFile(root, buildRoot, day);

const outPath = path.join(outDir, `visual-remote-diff-${pkg.version}.vsix`);
const command = [
  'npx --yes @vscode/vsce package --allow-missing-repository',
  `--ignoreFile "${ignoreFile}"`,
  `--out "${outPath}"`,
].join(' ');

const result = spawnSync(command, { cwd: root, stdio: 'inherit', shell: true });

if (result.error) {
  console.error(result.error);
  process.exit(1);
}

if (result.status === 0) {
  console.log(`\nVSIX：${path.relative(root, outPath)}`);
}

process.exit(result.status ?? 1);

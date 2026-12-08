'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  getBuildDay,
  ensureBuildDir,
  writeBootstrap,
  writeIgnoreFile,
} = require('./buildUtils');

const root = path.resolve(__dirname, '..');
const buildRoot = path.join(root, 'build');
const day = getBuildDay();
const outDir = ensureBuildDir(root, day);
const watch = process.argv.includes('--watch');

// The dated directory must exist before tsc starts in watch mode.
if (watch) {
  writeBootstrap(buildRoot);
  writeIgnoreFile(root, buildRoot, day);
}

const tsc = require.resolve('typescript/bin/tsc');
const args = [tsc, '-p', path.join(root, 'tsconfig.json'), '--outDir', path.relative(root, outDir)];
if (watch) {
  args.push('--watch', '--preserveWatchOutput');
}

const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });

if (result.error) {
  console.error(result.error);
  process.exit(1);
}

if (!watch && result.status === 0) {
  writeBootstrap(buildRoot);
  writeIgnoreFile(root, buildRoot, day);
  console.log(`编译输出：build/${day}/`);
}

process.exit(result.status ?? 1);

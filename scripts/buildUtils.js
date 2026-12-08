'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DATE_DIR = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

function pad(value) {
  return String(value).padStart(2, '0');
}

/** Local calendar date, e.g. 2026-12-08. */
function getBuildDay(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function listDateDirs(buildRoot) {
  if (!fs.existsSync(buildRoot)) {
    return [];
  }
  return fs
    .readdirSync(buildRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && DATE_DIR.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function ensureBuildDir(root, day) {
  const outDir = path.join(root, 'build', day);
  fs.mkdirSync(outDir, { recursive: true });
  return outDir;
}

/**
 * `build/extension.js` is a stable entry point for VS Code. It re-exports the
 * newest dated build so `main` never has to change between builds.
 */
function writeBootstrap(buildRoot) {
  const content = [
    "'use strict';",
    '',
    "const fs = require('fs');",
    "const path = require('path');",
    '',
    'const DATE_DIR = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;',
    'const candidates = fs',
    '  .readdirSync(__dirname, { withFileTypes: true })',
    '  .filter((entry) => entry.isDirectory() && DATE_DIR.test(entry.name))',
    '  .map((entry) => entry.name)',
    "  .filter((name) => fs.existsSync(path.join(__dirname, name, 'extension.js')))",
    '  .sort();',
    '',
    'if (candidates.length === 0) {',
    "  throw new Error('No compiled extension found under build/. Run npm run compile first.');",
    '}',
    '',
    "module.exports = require(path.join(__dirname, candidates[candidates.length - 1], 'extension.js'));",
    '',
  ].join('\n');
  fs.writeFileSync(path.join(buildRoot, 'extension.js'), content, 'utf8');
}

/**
 * Generates an ignore file that contains only the current dated build.
 * The user-level `.vscodeignore` is the base so both stay in sync.
 */
function writeIgnoreFile(root, buildRoot, day) {
  const basePath = path.join(root, '.vscodeignore');
  const base = fs.existsSync(basePath)
    ? fs
        .readFileSync(basePath, 'utf8')
        .split('\n')
        .map((line) => line.split('\r').join('').trim())
        .filter(Boolean)
    : [];

  const entries = new Set(base);
  entries.add('.vscodeignore.generated');
  entries.add('scripts/**');
  entries.add('**/*.vsix');
  for (const name of listDateDirs(buildRoot)) {
    if (name !== day) {
      entries.add(`build/${name}/**`);
    }
  }

  fs.writeFileSync(
    path.join(root, '.vscodeignore.generated'),
    `${Array.from(entries).join('\n')}\n`,
    'utf8'
  );
}

module.exports = {
  DATE_DIR,
  getBuildDay,
  listDateDirs,
  ensureBuildDir,
  writeBootstrap,
  writeIgnoreFile,
};

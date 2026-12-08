'use strict';

const fs = require('node:fs');
const path = require('node:path');

const buildRoot = path.join(__dirname, '..', 'build');
const dateDirs = fs.existsSync(buildRoot)
  ? fs
      .readdirSync(buildRoot, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(entry.name) &&
          fs.existsSync(path.join(buildRoot, entry.name, 'extension.js'))
      )
      .map((entry) => entry.name)
      .sort()
  : [];

if (dateDirs.length === 0) {
  throw new Error('找不到编译产物，请先运行 npm run compile。');
}

module.exports = path.join(buildRoot, dateDirs[dateDirs.length - 1]);

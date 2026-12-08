'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const buildDir = require('./buildDir');
const { buildTreeModel, entriesUnderFolder } = require(path.join(buildDir, 'treeModel'));

const entries = [
  { relPath: 'src/a.ts', status: 'modified' },
  { relPath: 'src/util/b.ts', status: 'localOnly' },
  { relPath: 'src/util/deep/c.ts', status: 'remoteOnly' },
  { relPath: 'docs/readme.md', status: 'remoteOnly' },
  { relPath: 'root.json', status: 'modified' },
];

test('builds folder hierarchy and aggregates stats', () => {
  const model = buildTreeModel(entries);
  assert.equal(model.stats.total, 5);
  assert.equal(model.stats.modified, 2);
  assert.equal(model.stats.localOnly, 1);
  assert.equal(model.stats.remoteOnly, 2);
  assert.deepEqual(model.folders.map((folder) => folder.name), ['docs', 'src']);
  assert.deepEqual(model.files.map((entry) => entry.relPath), ['root.json']);

  const src = model.folders[1];
  assert.equal(src.stats.total, 3);
  assert.equal(src.stats.modified, 1);
  assert.equal(src.stats.localOnly, 1);
  assert.equal(src.stats.remoteOnly, 1);
  assert.deepEqual(src.folders.map((folder) => folder.name), ['util']);
  assert.deepEqual(src.files.map((entry) => entry.relPath), ['src/a.ts']);

  const deep = src.folders[0].folders[0];
  assert.equal(deep.name, 'deep');
  assert.equal(deep.relPath, 'src/util/deep');
  assert.equal(deep.stats.total, 1);
});

test('sorts files naturally and ignores empty paths', () => {
  const model = buildTreeModel([
    { relPath: 'b10.txt', status: 'modified' },
    { relPath: 'b2.txt', status: 'modified' },
    { relPath: '', status: 'modified' },
  ]);
  assert.deepEqual(model.files.map((entry) => entry.relPath), ['b2.txt', 'b10.txt']);
  assert.equal(model.stats.total, 2);
});

test('collects entries below a folder recursively', () => {
  const all = [
    { relPath: 'src/a.ts', status: 'modified' },
    { relPath: 'src/util/b.ts', status: 'localOnly' },
    { relPath: 'srcX/c.ts', status: 'remoteOnly' },
    { relPath: 'src', status: 'modified' },
    { relPath: 'docs/d.md', status: 'remoteOnly' },
  ];
  assert.deepEqual(
    entriesUnderFolder(all, 'src').map((entry) => entry.relPath),
    ['src/a.ts', 'src/util/b.ts', 'src']
  );
  assert.deepEqual(
    entriesUnderFolder(all, 'src/util').map((entry) => entry.relPath),
    ['src/util/b.ts']
  );
  assert.equal(entriesUnderFolder(all, '').length, 5);
  assert.equal(entriesUnderFolder(all, 'missing').length, 0);
});

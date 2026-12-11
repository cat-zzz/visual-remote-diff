'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const buildDir = require('./buildDir');
const { RemoteSweeper } = require(path.join(buildDir, 'remoteSweep'));
const { IgnoreMatcher } = require(path.join(buildDir, 'glob'));

const TOKEN = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
const ROOT = '/remote';

function sizeOf(content) {
  return Buffer.byteLength(content);
}

function createWorld() {
  const files = new Map(); // relPath -> { content, mtimeMs }
  const dirs = new Map([['', 1000]]); // relDir -> mtimeMs
  const failDirs = new Set();
  const calls = { readdir: 0, stat: 0 };

  const relOf = (absolute) =>
    absolute === ROOT ? '' : absolute.startsWith(`${ROOT}/`) ? absolute.slice(ROOT.length + 1) : undefined;

  function listing(relDir) {
    const prefix = relDir ? `${relDir}/` : '';
    const names = new Map();
    for (const key of [...dirs.keys(), ...files.keys()]) {
      if (key === relDir || !key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const name = rest.split('/')[0];
      names.set(name, dirs.has(`${prefix}${name}`));
    }
    return [...names].map(([name, isDirectory]) => {
      const rel = relDir ? `${relDir}/${name}` : name;
      if (isDirectory) {
        return {
          name,
          meta: { size: 0, mtimeMs: dirs.get(rel), isDirectory: true, isFile: false, isSymbolicLink: false },
        };
      }
      const file = files.get(rel);
      return {
        name,
        meta: {
          size: sizeOf(file.content),
          mtimeMs: file.mtimeMs,
          isDirectory: false,
          isFile: true,
          isSymbolicLink: false,
        },
      };
    });
  }

  return {
    files,
    dirs,
    failDirs,
    calls,
    addDir(relDir, mtimeMs = 1000) {
      dirs.set(relDir, mtimeMs);
    },
    addFile(relPath, content, mtimeMs = 1000) {
      files.set(relPath, { content, mtimeMs });
      let current = relPath;
      let index = current.lastIndexOf('/');
      while (index > 0) {
        current = current.slice(0, index);
        if (!dirs.has(current)) dirs.set(current, 1000);
        index = current.lastIndexOf('/');
      }
    },
    client: {
      async readdir(absolute) {
        calls.readdir++;
        const relDir = relOf(absolute);
        if (failDirs.has(relDir)) throw new Error('boom');
        if (!dirs.has(relDir)) {
          const error = new Error('missing');
          error.code = 2;
          throw error;
        }
        return listing(relDir);
      },
      async stat(absolute) {
        calls.stat++;
        const rel = relOf(absolute);
        if (failDirs.has(rel)) throw new Error('boom');
        if (dirs.has(rel)) {
          return {
            size: 0,
            mtimeMs: dirs.get(rel),
            isDirectory: true,
            isFile: false,
            isSymbolicLink: false,
          };
        }
        const file = files.get(rel);
        if (!file) return undefined;
        return {
          size: sizeOf(file.content),
          mtimeMs: file.mtimeMs,
          isDirectory: false,
          isFile: true,
          isSymbolicLink: false,
        };
      },
    },
  };
}

function createSweeper(world, overrides = {}) {
  return new RemoteSweeper({
    client: world.client,
    remoteRoot: async () => ROOT,
    matcher: new IgnoreMatcher(['node_modules', '.git']),
    followDirectorySymlinks: false,
    mode: 'metadata',
    concurrency: 1,
    maxIndexEntries: 1000,
    budgetRtts: 100,
    budgetMs: 5000,
    logger: { warn() {} },
    ...overrides,
  });
}

function seedFromWorld(sweeper, world) {
  const fileMetadata = new Map();
  for (const [relPath, file] of world.files) {
    fileMetadata.set(relPath, { size: sizeOf(file.content), mtimeMs: file.mtimeMs });
  }
  const dirMetadata = new Map(world.dirs);
  sweeper.seed(fileMetadata, dirMetadata);
}

test('metadata sweep reports added, modified and deleted files, then settles', async () => {
  const world = createWorld();
  world.addDir('a');
  world.addDir('b');
  world.addFile('a/x.txt', 'x', 1000);
  world.addFile('a/y.txt', 'y', 1000);
  world.addFile('b/z.txt', 'z', 1000);
  const sweeper = createSweeper(world);
  seedFromWorld(sweeper, world);

  world.addFile('a/new.txt', 'new', 2000);
  world.files.set('a/y.txt', { content: 'yy', mtimeMs: 2000 });
  world.files.delete('b/z.txt');

  const first = await sweeper.run(TOKEN);
  assert.deepEqual(first.changed.sort(), ['a/new.txt', 'a/y.txt', 'b/z.txt']);
  assert.equal(first.complete, true);

  const second = await sweeper.run(TOKEN);
  assert.deepEqual(second.changed, []);
});

test('deleting a remote directory reports every known file below it', async () => {
  const world = createWorld();
  world.addDir('d');
  world.addFile('d/a.txt', 'a', 1000);
  world.addFile('d/b.txt', 'b', 1000);
  const sweeper = createSweeper(world);
  seedFromWorld(sweeper, world);

  world.files.delete('d/a.txt');
  world.files.delete('d/b.txt');
  world.dirs.delete('d');

  const result = await sweeper.run(TOKEN);
  assert.deepEqual(result.changed.sort(), ['d', 'd/a.txt', 'd/b.txt']);
});

test('a failed directory listing never produces deletions', async () => {
  const world = createWorld();
  world.addDir('a');
  world.addFile('a/x.txt', 'x', 1000);
  const sweeper = createSweeper(world);
  seedFromWorld(sweeper, world);

  world.failDirs.add('a');
  const failed = await sweeper.run(TOKEN);
  assert.deepEqual(failed.changed, []);

  world.failDirs.delete('a');
  const recovered = await sweeper.run(TOKEN);
  assert.deepEqual(recovered.changed, []);
});

test('structure mode stats every directory but lists only changed ones', async () => {
  const world = createWorld();
  world.addDir('a');
  world.addDir('b');
  world.addFile('a/x.txt', 'x', 1000);
  world.addFile('b/y.txt', 'y', 1000);
  const sweeper = createSweeper(world, { mode: 'structure' });
  seedFromWorld(sweeper, world);

  world.dirs.set('a', 2000);
  world.addFile('a/new.txt', 'new', 2000);

  const result = await sweeper.run(TOKEN);

  assert.deepEqual(result.changed, ['a/new.txt']);
  assert.equal(world.calls.readdir, 1);
  assert.equal(world.calls.stat, 3); // root, a, b
});

test('structure mode does not see content-only changes', async () => {
  const world = createWorld();
  world.addDir('a');
  world.addFile('a/x.txt', 'x', 1000);
  const sweeper = createSweeper(world, { mode: 'structure' });
  seedFromWorld(sweeper, world);

  world.files.set('a/x.txt', { content: 'xx', mtimeMs: 2000 });

  const result = await sweeper.run(TOKEN);
  assert.deepEqual(result.changed, []);
});

test('a new directory is discovered and traversed in the same cycle', async () => {
  const world = createWorld();
  const sweeper = createSweeper(world);
  seedFromWorld(sweeper, world);

  world.addDir('n');
  world.addFile('n/f.txt', 'f', 1000);

  const result = await sweeper.run(TOKEN);
  assert.deepEqual(result.changed, ['n/f.txt']);
});

test('budgeted runs resume from the cursor until the cycle completes', async () => {
  const world = createWorld();
  for (let i = 0; i < 5; i++) {
    world.addDir(`d${i}`);
    world.addFile(`d${i}/f.txt`, 'f', 1000);
  }
  const sweeper = createSweeper(world, { budgetRtts: 2 });
  seedFromWorld(sweeper, world);

  world.addFile('d3/late.txt', 'late', 2000);

  const changed = new Set();
  let complete = false;
  let runs = 0;
  while (!complete && runs < 20) {
    const result = await sweeper.run(TOKEN);
    for (const rel of result.changed) changed.add(rel);
    complete = result.complete;
    runs++;
  }

  assert.equal(complete, true);
  assert.ok(runs > 1, 'expected the cycle to span multiple runs');
  assert.ok(changed.has('d3/late.txt'));
});

test('overflow is reported when the metadata index grows past the limit', async () => {
  const world = createWorld();
  const sweeper = createSweeper(world, { maxIndexEntries: 3 });
  seedFromWorld(sweeper, world);

  for (let i = 0; i < 10; i++) {
    world.addFile(`f${i}.txt`, 'x', 1000);
  }

  const result = await sweeper.run(TOKEN);
  assert.equal(result.overflow, true);
  assert.equal(result.complete, false);
});

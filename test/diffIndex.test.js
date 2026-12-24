'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const buildDir = require('./buildDir');
const { DiffIndex } = require(path.join(buildDir, 'diffIndex'));

const TOKEN = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
const ROOT = '/remote';

function hashContent(content, ignoreLineEndings) {
  const buffer = Buffer.from(content, 'utf8');
  return crypto
    .createHash('sha256')
    .update(ignoreLineEndings ? buffer.filter((byte) => byte !== 0x0d) : buffer)
    .digest('hex');
}

function createFixture(overrides = {}) {
  const local = new Map();
  const localDirs = new Set(['']);
  const remote = new Map();
  const patches = [];
  const hashCalls = { local: 0, remote: 0 };
  let fullScanRequested = false;

  const config = {
    workspaceFolder: { uri: { fsPath: '/workspace' } },
    source: 'test',
    connection: { host: 'h', port: 22, username: 'u', remotePath: ROOT, connectTimeoutMs: 1000 },
    ignorePatterns: ['.git', 'node_modules'],
    concurrency: 4,
    compareConcurrency: 4,
    ignoreLineEndings: true,
    fastFilter: true,
    maxCompareFileSize: 16 * 1024 * 1024,
    followDirectorySymlinks: false,
    watchEnabled: true,
    watchDebounceMs: 300,
    watchFocusRevalidate: true,
    ...overrides,
  };

  const localFs = {
    async kind(relPath) {
      if (local.has(relPath)) return 'file';
      return localDirs.has(relPath) ? 'dir' : 'missing';
    },
    async info(relPath) {
      const file = local.get(relPath);
      return file ? { size: Buffer.byteLength(file.content), mtimeMs: file.mtimeMs } : undefined;
    },
    async children(relPath) {
      const prefix = relPath ? `${relPath}/` : '';
      const names = new Map();
      for (const key of [...local.keys(), ...localDirs]) {
        if (key === relPath || !key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const name = rest.split('/')[0];
        names.set(name, rest.includes('/') || localDirs.has(`${prefix}${name}`));
      }
      return [...names].map(([name, isDirectory]) => ({ name, isDirectory }));
    },
    async hash(relPath, ignoreLineEndings) {
      hashCalls.local++;
      return hashContent(local.get(relPath).content, ignoreLineEndings);
    },
  };

  const client = {
    async stat(remotePath) {
      const rel = remotePath.startsWith(`${ROOT}/`) ? remotePath.slice(ROOT.length + 1) : '';
      const file = remote.get(rel);
      if (!file) return undefined;
      return {
        size: Buffer.byteLength(file.content),
        mtimeMs: file.mtimeMs,
        isDirectory: false,
        isFile: true,
        isSymbolicLink: false,
      };
    },
    async hashFile(remotePath, ignoreLineEndings) {
      hashCalls.remote++;
      const rel = remotePath.startsWith(`${ROOT}/`) ? remotePath.slice(ROOT.length + 1) : '';
      const file = remote.get(rel);
      return { hash: hashContent(file.content, ignoreLineEndings), size: Buffer.byteLength(file.content) };
    },
  };

  const index = new DiffIndex({
    config,
    client,
    logger: { warn() {} },
    remoteRoot: async () => ROOT,
    onChange: (patch) => patches.push(patch),
    onRequestFullScan: () => {
      fullScanRequested = true;
    },
    localFs,
  });

  return {
    index,
    patches,
    hashCalls,
    local,
    localDirs,
    remote,
    addLocal(relPath, content, mtimeMs = 1000) {
      const parts = relPath.split('/');
      parts.pop();
      let current = '';
      for (const part of parts) {
        current = current ? `${current}/${part}` : part;
        localDirs.add(current);
      }
      local.set(relPath, { content, mtimeMs });
    },
    addRemote(relPath, content, mtimeMs = 1000) {
      remote.set(relPath, { content, mtimeMs });
    },
    get fullScanRequested() {
      return fullScanRequested;
    },
  };
}

function lastPatch(patches) {
  return patches[patches.length - 1];
}

test('new local file is reported as localOnly', async () => {
  const fx = createFixture();
  fx.addLocal('a.txt', 'hello', 1000);

  await fx.index.reconcile(['a.txt'], TOKEN);

  assert.equal(fx.index.get('a.txt').status, 'localOnly');
  assert.deepEqual(lastPatch(fx.patches).added.map((entry) => entry.relPath), ['a.txt']);
});

test('same-size file with different content is always hashed', async () => {
  const fx = createFixture();
  // mtimes are within the 2s fast-filter tolerance, so an mtime heuristic
  // would wrongly call this equal; content must decide.
  fx.addLocal('a.txt', 'hello', 1000);
  fx.addRemote('a.txt', 'world', 1500);

  await fx.index.reconcile(['a.txt'], TOKEN);

  assert.equal(fx.index.get('a.txt').status, 'modified');
  assert.ok(fx.hashCalls.local > 0);
  assert.ok(fx.hashCalls.remote > 0);

  fx.addRemote('a.txt', 'hello', 2500);
  fx.local.get('a.txt').mtimeMs = 2000;
  await fx.index.reconcile(['a.txt'], TOKEN);

  assert.equal(fx.index.get('a.txt'), undefined);
  assert.deepEqual(lastPatch(fx.patches).removed, ['a.txt']);
});

test('deleting a local file removes the entry or leaves it remoteOnly', async () => {
  const fx = createFixture();
  fx.addLocal('a.txt', 'a', 1000);
  fx.addLocal('b.txt', 'b', 1000);
  await fx.index.reconcile(['a.txt', 'b.txt'], TOKEN);
  fx.addRemote('b.txt', 'b', 1000);

  fx.local.delete('a.txt');
  fx.local.delete('b.txt');
  await fx.index.reconcile(['a.txt', 'b.txt'], TOKEN);

  assert.equal(fx.index.get('a.txt'), undefined);
  assert.equal(fx.index.get('b.txt').status, 'remoteOnly');
});

test('deleting a directory reconciles all known entries below it', async () => {
  const fx = createFixture();
  fx.addLocal('src/a.txt', 'a', 1000);
  fx.addLocal('src/b.txt', 'b', 1000);
  await fx.index.reconcile(['src/a.txt', 'src/b.txt'], TOKEN);
  assert.equal(fx.index.size, 2);

  fx.local.delete('src/a.txt');
  fx.local.delete('src/b.txt');
  fx.localDirs.delete('src');

  await fx.index.reconcile(['src'], TOKEN);

  assert.equal(fx.index.size, 0);
  const removed = fx.patches.flatMap((patch) => patch.removed).sort();
  assert.deepEqual(removed, ['src/a.txt', 'src/b.txt']);
});

test('a newly created directory is expanded and its files are checked', async () => {
  const fx = createFixture();
  fx.addLocal('new/x.txt', 'x', 1000);
  fx.addLocal('new/y.txt', 'y', 1000);

  await fx.index.reconcile(['new'], TOKEN);

  assert.equal(fx.index.get('new/x.txt').status, 'localOnly');
  assert.equal(fx.index.get('new/y.txt').status, 'localOnly');
});

test('revalidation skips entries whose metadata is unchanged', async () => {
  const fx = createFixture();
  fx.addLocal('a.txt', 'hello', 1000);
  fx.addRemote('a.txt', 'world', 1000);
  await fx.index.reconcile(['a.txt'], TOKEN);
  assert.equal(fx.index.get('a.txt').status, 'modified');

  const before = { ...fx.hashCalls };
  const patchesBefore = fx.patches.length;
  await fx.index.revalidate(TOKEN);

  assert.deepEqual(fx.hashCalls, before);
  assert.equal(fx.patches.length, patchesBefore);
});

test('hash results are cached by size and mtime', async () => {
  const fx = createFixture();
  fx.addLocal('a.txt', 'hello', 1000);
  fx.addRemote('a.txt', 'world', 1000);

  await fx.index.reconcile(['a.txt'], TOKEN);
  const afterFirst = { ...fx.hashCalls };
  await fx.index.reconcile(['a.txt'], TOKEN);

  assert.deepEqual(fx.hashCalls, afterFirst);
});

test('a file replaced by a directory drops the stale entry', async () => {
  const fx = createFixture();
  fx.addLocal('x', 'file', 1000);
  await fx.index.reconcile(['x'], TOKEN);
  assert.equal(fx.index.get('x').status, 'localOnly');

  fx.local.delete('x');
  fx.addLocal('x/y.txt', 'y', 2000);

  await fx.index.reconcile([{ relPath: 'x', kind: 'create' }], TOKEN);

  assert.equal(fx.index.get('x'), undefined);
  assert.equal(fx.index.get('x/y.txt').status, 'localOnly');
});

test('a directory replaced by a file reconciles its former children', async () => {
  const fx = createFixture();
  fx.addLocal('d/a.txt', 'a', 1000);
  fx.addLocal('d/b.txt', 'b', 1000);
  await fx.index.reconcile(['d/a.txt', 'd/b.txt'], TOKEN);

  fx.local.delete('d/a.txt');
  fx.local.delete('d/b.txt');
  fx.localDirs.delete('d');
  fx.addLocal('d', 'now a file', 2000);

  await fx.index.reconcile([{ relPath: 'd', kind: 'create' }], TOKEN);

  assert.equal(fx.index.get('d/a.txt'), undefined);
  assert.equal(fx.index.get('d/b.txt'), undefined);
  assert.equal(fx.index.get('d').status, 'localOnly');
});

test('huge new directories fall back to a full scan', async () => {
  const fx = createFixture();
  fx.localDirs.add('big');
  for (let i = 0; i < 501; i++) {
    fx.local.set(`big/f${i}.txt`, { content: 'x', mtimeMs: 1000 });
  }

  await fx.index.reconcile(['big'], TOKEN);

  assert.equal(fx.fullScanRequested, true);
  assert.equal(fx.index.size, 0);
});

test('changing remote content emits an updated patch and marks remoteChanged', async () => {
  const fx = createFixture();
  fx.addLocal('a.txt', 'hello', 1000);
  fx.addRemote('a.txt', 'world', 1000);
  await fx.index.reconcile(['a.txt'], TOKEN);
  assert.equal(lastPatch(fx.patches).added.length, 1);

  fx.addRemote('a.txt', 'world!', 2000);
  await fx.index.reconcile(['a.txt'], TOKEN);

  const patch = lastPatch(fx.patches);
  assert.deepEqual(patch.added, []);
  assert.deepEqual(patch.removed, []);
  assert.equal(patch.updated.length, 1);
  assert.equal(patch.updated[0].relPath, 'a.txt');
  assert.equal(patch.updated[0].status, 'modified');
  assert.equal(patch.updated[0].remoteSize, 6);
  assert.equal(patch.updated[0].remoteMtime, 2000);
  assert.deepEqual(patch.remoteChanged, ['a.txt']);
});

test('changing local content emits an updated patch without marking remoteChanged', async () => {
  const fx = createFixture();
  fx.addLocal('a.txt', 'hello', 1000);
  fx.addRemote('a.txt', 'world', 1000);
  await fx.index.reconcile(['a.txt'], TOKEN);

  fx.local.set('a.txt', { content: 'HELLO', mtimeMs: 2000 });
  await fx.index.reconcile(['a.txt'], TOKEN);

  const patch = lastPatch(fx.patches);
  assert.deepEqual(patch.added, []);
  assert.deepEqual(patch.removed, []);
  assert.equal(patch.updated.length, 1);
  assert.equal(patch.updated[0].relPath, 'a.txt');
  assert.equal(patch.updated[0].status, 'modified');
  assert.equal(patch.updated[0].localMtime, 2000);
  assert.deepEqual(patch.remoteChanged, []);
});

test('deleting a local file still present remotely updates the entry to remoteOnly', async () => {
  const fx = createFixture();
  fx.addLocal('a.txt', 'hello', 1000);
  fx.addRemote('a.txt', 'world', 1000);
  await fx.index.reconcile(['a.txt'], TOKEN);
  assert.equal(fx.index.get('a.txt').status, 'modified');

  fx.local.delete('a.txt');
  await fx.index.reconcile(['a.txt'], TOKEN);

  const patch = lastPatch(fx.patches);
  assert.deepEqual(patch.added, []);
  assert.deepEqual(patch.removed, []);
  assert.equal(patch.updated.length, 1);
  assert.equal(patch.updated[0].relPath, 'a.txt');
  assert.equal(patch.updated[0].status, 'remoteOnly');
  assert.equal(patch.updated[0].localSize, undefined);
  assert.equal(patch.updated[0].remoteSize, 5);
  assert.deepEqual(patch.remoteChanged, []);
});

test('deleting a local-only file emits a removed patch', async () => {
  const fx = createFixture();
  fx.addLocal('a.txt', 'hello', 1000);
  await fx.index.reconcile(['a.txt'], TOKEN);
  assert.equal(fx.index.get('a.txt').status, 'localOnly');

  fx.local.delete('a.txt');
  await fx.index.reconcile(['a.txt'], TOKEN);

  const patch = lastPatch(fx.patches);
  assert.deepEqual(patch.added, []);
  assert.deepEqual(patch.updated, []);
  assert.deepEqual(patch.removed, ['a.txt']);
  assert.deepEqual(patch.remoteChanged, []);
});

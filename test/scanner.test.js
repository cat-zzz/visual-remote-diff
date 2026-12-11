'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const buildDir = require('./buildDir');
const { RemoteDiffScanner } = require(path.join(buildDir, 'scanner'));

const TOKEN = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
const PROGRESS = { report() {} };
const LOGGER = { info() {}, warn() {}, error() {}, show() {} };
const REMOTE_ROOT = '/remote';

function hashContent(content, ignoreLineEndings) {
  const buffer = Buffer.from(content, 'utf8');
  return crypto
    .createHash('sha256')
    .update(ignoreLineEndings ? buffer.filter((byte) => byte !== 0x0d) : buffer)
    .digest('hex');
}

function createRemote(files) {
  const dirs = new Set(['']);
  for (const relPath of files.keys()) {
    const parts = relPath.split('/');
    parts.pop();
    let current = '';
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      dirs.add(current);
    }
  }
  const relOf = (absolute) =>
    absolute.startsWith(`${REMOTE_ROOT}/`) ? absolute.slice(REMOTE_ROOT.length + 1) : '';

  return {
    async resolveRoot() {
      return REMOTE_ROOT;
    },
    async readdir(absolute) {
      const relDir = absolute === REMOTE_ROOT ? '' : relOf(absolute);
      if (!dirs.has(relDir)) {
        const error = new Error('missing');
        error.code = 2;
        throw error;
      }
      const prefix = relDir ? `${relDir}/` : '';
      const seen = new Map();
      for (const key of [...files.keys(), ...dirs]) {
        if (key === relDir || !key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const name = rest.split('/')[0];
        const isDirectory = dirs.has(`${prefix}${name}`);
        seen.set(name, isDirectory);
      }
      return [...seen].map(([name, isDirectory]) => {
        const rel = relDir ? `${relDir}/${name}` : name;
        const file = files.get(rel);
        return {
          name,
          meta: {
            size: isDirectory ? 0 : Buffer.byteLength(file.content),
            mtimeMs: isDirectory ? 0 : file.mtimeMs,
            isDirectory,
            isFile: !isDirectory,
            isSymbolicLink: false,
          },
        };
      });
    },
    async stat(absolute) {
      const rel = relOf(absolute);
      if (dirs.has(rel)) {
        return {
          size: 0,
          mtimeMs: 0,
          isDirectory: true,
          isFile: false,
          isSymbolicLink: false,
        };
      }
      const file = files.get(rel);
      if (!file) return undefined;
      return {
        size: Buffer.byteLength(file.content),
        mtimeMs: file.mtimeMs,
        isDirectory: false,
        isFile: true,
        isSymbolicLink: false,
      };
    },
    async realpath(absolute) {
      return absolute;
    },
    async hashFile(absolute, ignoreLineEndings) {
      const file = files.get(relOf(absolute));
      return {
        hash: hashContent(file.content, ignoreLineEndings),
        size: Buffer.byteLength(file.content),
      };
    },
  };
}

test('full scan classifies local-only, remote-only, modified, equal and CRLF-only files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vrd-scan-'));
  try {
    const write = (relPath, contents) => {
      const absolute = path.join(root, ...relPath.split('/'));
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, contents);
      return fs.statSync(absolute).mtimeMs;
    };

    const localMtime = write('same.txt', 'same');
    const modMtime = write('mod.txt', 'abcd');
    const crlfMtime = write('crlf.txt', 'a\r\nb\r\n');
    write('local.txt', 'local');

    const remoteFiles = new Map([
      ['same.txt', { content: 'same', mtimeMs: localMtime + 500 }],
      ['mod.txt', { content: 'wxyz', mtimeMs: modMtime - 10_000 }],
      ['crlf.txt', { content: 'a\nb\n', mtimeMs: crlfMtime }],
      ['remote.txt', { content: 'remote', mtimeMs: 1000 }],
    ]);

    const config = {
      workspaceFolder: { uri: { fsPath: root } },
      source: 'test',
      connection: { host: 'h', port: 22, username: 'u', remotePath: REMOTE_ROOT, connectTimeoutMs: 1000 },
      ignorePatterns: ['.git'],
      concurrency: 4,
      compareConcurrency: 4,
      ignoreLineEndings: true,
      fastFilter: true,
      maxCompareFileSize: 16 * 1024 * 1024,
      followDirectorySymlinks: false,
      watchEnabled: false,
      watchDebounceMs: 300,
      watchFocusRevalidate: false,
    };

    const result = await new RemoteDiffScanner(config, createRemote(remoteFiles), LOGGER).scan(
      TOKEN,
      PROGRESS
    );
    const statuses = Object.fromEntries(result.entries.map((entry) => [entry.relPath, entry.status]));

    assert.deepEqual(statuses, {
      'local.txt': 'localOnly',
      'remote.txt': 'remoteOnly',
      'mod.txt': 'modified',
    });
    assert.equal(result.localFiles, 4);
    assert.equal(result.remoteFiles, 4);
    assert.equal(result.remoteRoot, REMOTE_ROOT);
    assert.deepEqual([...result.remoteFileMetadata.keys()].sort(), [
      'crlf.txt',
      'mod.txt',
      'remote.txt',
      'same.txt',
    ]);
    assert.deepEqual([...result.remoteDirMetadata.keys()], ['']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

'use strict';

/**
 * End-to-end test against a real SFTP server.
 *
 * Opt-in because it needs an SSH server and a key:
 *   VRD_INTEGRATION=1 node --test test/integration.test.js
 *
 * Defaults target the temporary WSL sshd on 127.0.0.1:2222 with the key in
 * .test-tmp/client_key. Override with VRD_SSH_HOST / VRD_SSH_PORT /
 * VRD_SSH_USER / VRD_SSH_KEY / VRD_SSH_REMOTE_BASE.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const buildDir = require('./buildDir');
const { RemoteClient } = require(path.join(buildDir, 'ssh', 'remoteClient'));
const { RemoteDiffScanner } = require(path.join(buildDir, 'scanner'));

const ENABLED = process.env.VRD_INTEGRATION === '1';
const HOST = process.env.VRD_SSH_HOST || '127.0.0.1';
const PORT = Number(process.env.VRD_SSH_PORT || 2222);
const USER = process.env.VRD_SSH_USER || 'user';
const KEY = process.env.VRD_SSH_KEY || path.join(__dirname, '..', '.test-tmp', 'client_key');
const RUN_ID = `${Date.now().toString(36)}-${process.pid}`;
const LOCAL_ROOT = path.join(__dirname, '..', '.test-tmp', `local-${RUN_ID}`);
const REMOTE_PATH = process.env.VRD_SSH_REMOTE_BASE || `~/.cache/vrd-it-${RUN_ID}`;
const MTIME = 1_700_000_000_000;

const logger = { info() {}, warn() {}, error() {}, show() {} };
const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
const progress = { report() {} };

function connection(overrides = {}) {
  return {
    host: HOST,
    port: PORT,
    username: USER,
    privateKeyPath: KEY,
    remotePath: REMOTE_PATH,
    connectTimeoutMs: 10000,
    ...overrides,
  };
}

function config(overrides = {}) {
  return {
    workspaceFolder: { uri: { fsPath: LOCAL_ROOT } },
    source: 'integration-test',
    connection: connection(),
    ignorePatterns: ['.git', 'build', 'third_party'],
    concurrency: 4,
    compareConcurrency: 2,
    ignoreLineEndings: true,
    fastFilter: true,
    maxCompareFileSize: 16 * 1024 * 1024,
    followDirectorySymlinks: false,
    autoRefresh: false,
    ...overrides,
  };
}

function writeLocal(relPath, contents) {
  const absolute = path.join(LOCAL_ROOT, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, contents);
  return absolute;
}

function toMap(entries) {
  return Object.fromEntries(entries.map((entry) => [entry.relPath, entry.status]));
}

test('scans a real SFTP tree and classifies differences', { skip: !ENABLED }, async () => {
  fs.rmSync(LOCAL_ROOT, { recursive: true, force: true });
  fs.mkdirSync(LOCAL_ROOT, { recursive: true });

  const same = writeLocal('src/same.ts', 'export const same = 1;\n');
  writeLocal('src/same-hash.ts', 'export const hash = 1;\n');
  writeLocal('src/modified.ts', 'local version\n');
  writeLocal('src/equal-size.ts', 'AAAA\n');
  writeLocal('src/eol-only.ts', 'line1\nline2\n');
  writeLocal('src/local-only.ts', 'only local\n');
  writeLocal('src/nested/deep/file.txt', 'deep local\n');
  writeLocal('docs/说明.md', '本地文档\n');
  writeLocal('bin/data.bin', Buffer.from([0x00, 0x01, 0x02]));
  writeLocal('.git/config', 'ignored local\n');
  writeLocal('build/out.o', 'ignored local\n');
  writeLocal('third_party/lib.c', 'ignored local only\n');
  fs.utimesSync(same, new Date(MTIME), new Date(MTIME));
  fs.utimesSync(path.join(LOCAL_ROOT, 'src', 'same-hash.ts'), new Date(MTIME - 500_000), new Date(MTIME - 500_000));
  for (const rel of ['src/equal-size.ts', 'docs/说明.md', 'bin/data.bin']) {
    const absolute = path.join(LOCAL_ROOT, ...rel.split('/'));
    fs.utimesSync(absolute, new Date(MTIME), new Date(MTIME));
  }

  const client = new RemoteClient(connection(), logger);
  try {
    const root = await client.resolveRoot(REMOTE_PATH);
    assert.match(root, /^\//);

    await client.writeFile(`${root}/src/same.ts`, Buffer.from('export const same = 1;\n'));
    await client.writeFile(`${root}/src/same-hash.ts`, Buffer.from('export const hash = 1;\n'));
    await client.writeFile(`${root}/src/modified.ts`, Buffer.from('remote version with more text\n'));
    await client.writeFile(`${root}/src/equal-size.ts`, Buffer.from('BBBB\n'));
    await client.writeFile(`${root}/src/eol-only.ts`, Buffer.from('line1\r\nline2\r\n'));
    await client.writeFile(`${root}/src/remote-only.ts`, Buffer.from('only remote\n'));
    await client.writeFile(`${root}/src/nested/deep/file.txt`, Buffer.from('deep remote\n'));
    await client.writeFile(`${root}/docs/说明.md`, Buffer.from('远端文档\n'));
    await client.writeFile(`${root}/bin/data.bin`, Buffer.from([0x00, 0x01, 0x03]));
    await client.writeFile(`${root}/.git/config`, Buffer.from('ignored remote\n'));
    await client.writeFile(`${root}/build/out.o`, Buffer.from('ignored remote\n'));
    await client.writeFile(`${root}/third_party/lib.c`, Buffer.from('ignored remote\n'));
    await client.utimes(`${root}/src/same.ts`, MTIME);

    const result = await new RemoteDiffScanner(config(), client, logger).scan(token, progress);
    const statuses = toMap(result.entries);

    assert.deepEqual(statuses, {
      'src/modified.ts': 'modified',
      'src/equal-size.ts': 'modified',
      'src/local-only.ts': 'localOnly',
      'src/remote-only.ts': 'remoteOnly',
      'src/nested/deep/file.txt': 'modified',
      'docs/说明.md': 'modified',
      'bin/data.bin': 'modified',
    });
    assert.equal(
      result.entries.some((entry) => entry.relPath.startsWith('.git/') || entry.relPath.startsWith('build/')),
      false
    );
    assert.equal(result.remoteRoot, root);

    const strict = await new RemoteDiffScanner(
      config({ ignoreLineEndings: false }),
      client,
      logger
    ).scan(token, progress);
    const strictStatuses = toMap(strict.entries);
    assert.equal(strictStatuses['src/eol-only.ts'], 'modified');
    assert.equal(strictStatuses['src/same-hash.ts'], undefined);
    assert.equal(strictStatuses['src/same.ts'], undefined);

    // Upload / download round trip through the same primitives the commands use.
    const uploadPath = `${root}/upload/新文件.txt`;
    await client.writeFile(uploadPath, Buffer.from('hello 世界\n'));
    assert.equal((await client.readFileBuffer(uploadPath)).toString('utf8'), 'hello 世界\n');
    await client.utimes(uploadPath, MTIME);
    const meta = await client.stat(uploadPath);
    assert.equal(meta?.isFile, true);
    assert.equal(meta?.size, Buffer.byteLength('hello 世界\n'));
    assert.ok(Math.abs((meta?.mtimeMs ?? 0) - MTIME) < 2000);
  } finally {
    client.dispose();
    fs.rmSync(LOCAL_ROOT, { recursive: true, force: true });
  }
});

test('host key fingerprint verification', { skip: !ENABLED }, async () => {
  const publicKeyPath = path.join(__dirname, '..', '.test-tmp', 'host_key.pub');
  if (!fs.existsSync(publicKeyPath)) {
    return;
  }
  const base64 = fs.readFileSync(publicKeyPath, 'utf8').trim().split(/\s+/)[1];
  const fingerprint = `SHA256:${crypto
    .createHash('sha256')
    .update(Buffer.from(base64, 'base64'))
    .digest('base64')
    .replace(/=+$/, '')}`;

  const good = new RemoteClient(connection({ hostFingerprint: fingerprint }), logger);
  try {
    await good.ensureConnected();
    assert.equal(good.isConnected, true);
  } finally {
    good.dispose();
  }

  const bad = new RemoteClient(connection({ hostFingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }), logger);
  try {
    await assert.rejects(() => bad.ensureConnected(), /主机密钥|fingerprint|Host|verification|denied|握手|handshake|connect/i);
  } finally {
    bad.dispose();
  }
});

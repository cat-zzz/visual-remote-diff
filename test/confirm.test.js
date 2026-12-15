'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const buildDir = require('./buildDir');
const {
  OverwriteConfirmation,
  skipConfirmLabel,
} = require(path.join(buildDir, 'confirm'));

test('skip button proceeds and suppresses upload, download and delete together', async () => {
  const policy = new OverwriteConfirmation();
  const calls = [];
  const prompt = async (message, confirmLabel, skipLabel) => {
    calls.push({ message, confirmLabel, skipLabel });
    return skipLabel;
  };

  assert.equal(await policy.confirm('upload', '覆盖远端？', '上传', prompt), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].skipLabel, skipConfirmLabel('upload'));
  assert.equal(policy.suppressedFor('upload'), true);
  assert.equal(policy.suppressedFor('download'), true);
  assert.equal(policy.suppressedFor('delete'), true);

  assert.equal(await policy.confirm('upload', '覆盖远端？', '上传', prompt), true);
  assert.equal(await policy.confirm('download', '覆盖本地？', '下载', prompt), true);
  assert.equal(await policy.confirm('delete', '删除远端文件？', '删除远端', prompt), true);
  assert.equal(calls.length, 1);
});

test('cancel declines the operation and does not suppress', async () => {
  const policy = new OverwriteConfirmation();
  assert.equal(await policy.confirm('upload', 'm', '上传', async () => undefined), false);
  assert.equal(policy.suppressedFor('upload'), false);
  assert.equal(policy.suppressedFor('download'), false);
  assert.equal(policy.suppressedFor('delete'), false);
});

test('confirm proceeds once without suppressing', async () => {
  const policy = new OverwriteConfirmation();
  assert.equal(await policy.confirm('upload', 'm', '上传', async () => '上传'), true);
  assert.equal(policy.suppressedFor('upload'), false);
  let prompted = 0;
  await policy.confirm('download', 'm', '下载', async () => {
    prompted++;
    return undefined;
  });
  assert.equal(prompted, 1);
});

test('each direction keeps its own confirm and skip labels', async () => {
  const policy = new OverwriteConfirmation();
  const seen = [];
  const prompt = async (message, confirmLabel, skipLabel) => {
    seen.push({ confirmLabel, skipLabel });
    return undefined;
  };

  await policy.confirm('upload', 'm', 'Upload', prompt);
  await policy.confirm('download', 'm', 'Download', prompt);
  await policy.confirm('delete', 'm', 'Delete Remote', prompt);

  assert.equal(skipConfirmLabel('upload'), "Upload & Don't Ask Again");
  assert.equal(skipConfirmLabel('download'), "Download & Don't Ask Again");
  assert.equal(skipConfirmLabel('delete'), "Delete & Don't Ask Again");
  assert.deepEqual(
    seen.map((call) => call.skipLabel),
    ["Upload & Don't Ask Again", "Download & Don't Ask Again", "Delete & Don't Ask Again"]
  );
});

test('choosing skip in a new window prompts again, regardless of direction', async () => {
  const first = new OverwriteConfirmation();
  await first.confirm('download', 'm', '下载', async () => skipConfirmLabel('download'));

  const second = new OverwriteConfirmation();
  let prompted = 0;
  const choice = await second.confirm('delete', 'm', '删除远端', async () => {
    prompted++;
    return undefined;
  });
  assert.equal(choice, false);
  assert.equal(prompted, 1);
});

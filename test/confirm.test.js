'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const buildDir = require('./buildDir');
const { OverwriteConfirmation, SKIP_CONFIRM_LABEL } = require(path.join(buildDir, 'confirm'));

test('skip button proceeds and suppresses only that direction', async () => {
  const policy = new OverwriteConfirmation();
  const calls = [];
  const prompt = async (message, confirmLabel, skipLabel) => {
    calls.push({ message, confirmLabel, skipLabel });
    return message.includes('远端') ? skipLabel : confirmLabel;
  };

  assert.equal(await policy.confirm('upload', '覆盖远端？', '覆盖远端', prompt), true);
  assert.equal(policy.suppressedFor('upload'), true);
  assert.equal(policy.suppressedFor('download'), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].skipLabel, SKIP_CONFIRM_LABEL);

  assert.equal(await policy.confirm('upload', '覆盖远端？', '覆盖远端', prompt), true);
  assert.equal(calls.length, 1);

  assert.equal(await policy.confirm('download', '覆盖本地？', '覆盖本地', prompt), true);
  assert.equal(policy.suppressedFor('download'), false);
  assert.equal(calls.length, 2);
});

test('cancel declines the operation and does not suppress', async () => {
  const policy = new OverwriteConfirmation();
  assert.equal(await policy.confirm('upload', 'm', '覆盖远端', async () => undefined), false);
  assert.equal(policy.suppressedFor('upload'), false);
});

test('confirm proceeds once without suppressing', async () => {
  const policy = new OverwriteConfirmation();
  assert.equal(await policy.confirm('upload', 'm', '覆盖远端', async () => '覆盖远端'), true);
  assert.equal(policy.suppressedFor('upload'), false);
});

test('a new window (new policy instance) prompts again', async () => {
  const first = new OverwriteConfirmation();
  await first.confirm('download', 'm', '覆盖本地', async () => SKIP_CONFIRM_LABEL);

  let prompted = 0;
  const second = new OverwriteConfirmation();
  await second.confirm('download', 'm', '覆盖本地', async () => {
    prompted++;
    return undefined;
  });
  assert.equal(prompted, 1);
});

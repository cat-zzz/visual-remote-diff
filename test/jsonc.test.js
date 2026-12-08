'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const buildDir = require('./buildDir');
const { parseJsonc, stripJsonComments, stripTrailingCommas } = require(path.join(buildDir, 'jsonc'));

test('strips line and block comments', () => {
  const input = '{\n  // comment\n  "a": 1, /* block */\n  "b": "http://example.com" // tail\n}';
  assert.deepEqual(parseJsonc(input), { a: 1, b: 'http://example.com' });
});

test('trailing commas are allowed', () => {
  const input = '{ "a": [1, 2,], "b": { "c": 3, }, }';
  assert.deepEqual(parseJsonc(input), { a: [1, 2], b: { c: 3 } });
});

test('comment-like content inside strings is preserved', () => {
  const input = '{"s": "a // not a comment", "t": "/* nope */", "u": "x,}"}';
  assert.deepEqual(parseJsonc(input), {
    s: 'a // not a comment',
    t: '/* nope */',
    u: 'x,}',
  });
});

test('escaped quotes do not end strings early', () => {
  const input = '{"s": "quote: \\" // still string", "a": 1}';
  assert.deepEqual(parseJsonc(input), { s: 'quote: " // still string', a: 1 });
});

test('strip helpers are idempotent', () => {
  const input = '{"a": 1,}';
  assert.equal(stripTrailingCommas(stripJsonComments(input)), '{"a": 1}');
});

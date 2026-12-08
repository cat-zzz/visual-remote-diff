'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const buildDir = require('./buildDir');
const { IgnoreMatcher, compileGlob } = require(path.join(buildDir, 'glob'));

function ignored(patterns, relPath, isDirectory = false) {
  return new IgnoreMatcher(patterns).isIgnored(relPath, isDirectory);
}

test('plain directory names match at any depth', () => {
  assert.equal(ignored(['.git'], '.git/config'), true);
  assert.equal(ignored(['.git'], 'a/.git/config'), true);
  assert.equal(ignored(['.git'], '.gitignore'), false);
  assert.equal(ignored(['node_modules'], 'a/node_modules', true), true);
  assert.equal(ignored(['node_modules'], 'a/node_modules/x.js'), true);
  assert.equal(ignored(['node_modules'], 'a/node_modules2/x.js'), false);
});

test('comments and empty patterns are skipped', () => {
  assert.equal(ignored(['# comment', '', '   '], 'x.js'), false);
  assert.equal(compileGlob('# comment'), undefined);
  assert.equal(compileGlob('   '), undefined);
});

test('globstar patterns', () => {
  assert.equal(ignored(['**/node_modules/**'], 'node_modules/a.js'), true);
  assert.equal(ignored(['**/node_modules/**'], 'x/node_modules/a/b.js'), true);
  assert.equal(ignored(['**/node_modules/**'], 'x/node_modules2/a'), false);
  assert.equal(ignored(['dist/**'], 'dist/a/b.js'), true);
  assert.equal(ignored(['dist/**'], 'dist', true), true);
  assert.equal(ignored(['dist/**'], 'distx/a'), false);
  assert.equal(ignored(['**/*.log'], 'a.log'), true);
  assert.equal(ignored(['**/*.log'], 'x/y/a.log'), true);
});

test('single star and question mark stay inside a segment', () => {
  assert.equal(ignored(['*.log'], 'a.log'), true);
  assert.equal(ignored(['*.log'], 'x/a.log'), true);
  assert.equal(ignored(['*.log'], 'x/a.log.txt'), false);
  assert.equal(ignored(['src/*.ts'], 'src/a.ts'), true);
  assert.equal(ignored(['src/*.ts'], 'src/sub/a.ts'), false);
  assert.equal(ignored(['src/?.ts'], 'src/a.ts'), true);
  assert.equal(ignored(['src/?.ts'], 'src/ab.ts'), false);
});

test('directory-only patterns ignore the directory and its contents', () => {
  assert.equal(ignored(['build/'], 'build'), false);
  assert.equal(ignored(['build/'], 'build', true), true);
  assert.equal(ignored(['build/'], 'build/a', false), true);
  assert.equal(ignored(['build/'], 'x/build/y'), true);
  assert.equal(ignored(['out/'], 'out'), false);
  assert.equal(ignored(['out/'], 'out', true), true);
});

test('braces and character classes', () => {
  assert.equal(ignored(['*.{ts,js}'], 'a.ts'), true);
  assert.equal(ignored(['*.{ts,js}'], 'x/a.js'), true);
  assert.equal(ignored(['*.{ts,js}'], 'a.css'), false);
  assert.equal(ignored(['file[0-9].txt'], 'file3.txt'), true);
  assert.equal(ignored(['file[0-9].txt'], 'filex.txt'), false);
  assert.equal(ignored(['file[!0-9].txt'], 'filex.txt'), true);
});

test('negation rules are applied in order', () => {
  const patterns = ['*.log', '!keep.log'];
  assert.equal(ignored(patterns, 'debug.log'), true);
  assert.equal(ignored(patterns, 'keep.log'), false);
  assert.equal(ignored(patterns, 'x/debug.log'), true);
  assert.equal(ignored(patterns, 'x/keep.log'), false);
});

test('leading ./ and slashes are normalized', () => {
  assert.equal(ignored(['./dist'], 'dist'), true);
  assert.equal(ignored(['/dist'], 'dist'), true);
  assert.equal(ignored(['dist/'], 'dist', true), true);
});

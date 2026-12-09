'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const buildDir = require('./buildDir');
const { t } = require(path.join(buildDir, 'i18n'));

const ROOT = path.resolve(__dirname, '..');

function listTsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

function placeholders(text) {
  return [...new Set([...text.matchAll(/\{(\d+)\}/g)].map((m) => m[1]))].sort();
}

test('t() formats positional placeholders outside VS Code', () => {
  assert.equal(t('Plain message'), 'Plain message');
  assert.equal(t('{0} -> {1} ({0})', 'local', 'remote'), 'local -> remote (local)');
  assert.equal(t('Keep {2} when missing', 'a'), 'Keep {2} when missing');
});

test('package.json %key% placeholders match package.nls*.json', () => {
  const pkgText = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
  const pkgKeys = [...new Set([...pkgText.matchAll(/%([a-zA-Z0-9_.]+)%/g)].map((m) => m[1]))].sort();
  assert.ok(pkgKeys.length > 0);

  for (const file of ['package.nls.json', 'package.nls.zh-cn.json']) {
    const data = JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    assert.deepEqual(Object.keys(data).sort(), pkgKeys, `${file} keys must match package.json`);
    for (const [k, v] of Object.entries(data)) {
      assert.equal(typeof v, 'string', `${file}:${k} must be a string`);
      assert.ok(v.trim().length > 0, `${file}:${k} must not be empty`);
    }
  }
});

test('src t() keys match l10n/bundle.l10n.zh-cn.json with no hardcoded Chinese in code', () => {
  const keys = new Set();
  for (const file of listTsFiles(path.join(ROOT, 'src'))) {
    const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true);
    function visit(node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 't') {
        const arg = node.arguments[0];
        assert.ok(arg && ts.isStringLiteralLike(arg), `t() must take a literal key in ${file}`);
        keys.add(arg.text);
      }
      if (
        ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        assert.equal(
          /[\u4e00-\u9fff]/.test(node.text),
          false,
          `Unexpected hardcoded Chinese in ${file}: ${node.text}`
        );
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }

  const zhBundle = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'l10n', 'bundle.l10n.zh-cn.json'), 'utf8')
  );
  assert.deepEqual(Object.keys(zhBundle).sort(), [...keys].sort(), 'bundle.l10n.zh-cn.json keys mismatch');

  for (const [key, value] of Object.entries(zhBundle)) {
    assert.equal(typeof value, 'string');
    assert.ok(value.trim().length > 0, `Empty translation for ${key}`);
    assert.deepEqual(
      placeholders(value),
      placeholders(key),
      `Placeholder mismatch for translation of: ${key}`
    );
  }
});

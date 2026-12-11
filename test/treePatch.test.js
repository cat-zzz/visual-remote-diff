'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const buildDir = require('./buildDir');

class FakeEventEmitter {
  constructor() {
    this.listeners = [];
    this.event = (listener) => {
      this.listeners.push(listener);
      return { dispose: () => undefined };
    };
  }
  fire(value) {
    for (const listener of [...this.listeners]) listener(value);
  }
  dispose() {
    this.listeners = [];
  }
}

const fakeVscode = {
  EventEmitter: FakeEventEmitter,
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  TreeItem: class {
    constructor(label, collapsibleState) {
      this.label = label;
      this.collapsibleState = collapsibleState;
    }
  },
  MarkdownString: class {
    appendMarkdown(value) {
      this.value = (this.value ?? '') + value;
    }
  },
  ThemeIcon: class {
    constructor(id, color) {
      this.id = id;
      this.color = color;
    }
  },
  ThemeColor: class {
    constructor(id) {
      this.id = id;
    }
  },
  FileDecoration: class {
    constructor(badge, tooltip, color) {
      this.badge = badge;
      this.tooltip = tooltip;
      this.color = color;
    }
  },
  Uri: {
    from: (parts) => ({ scheme: parts.scheme, path: parts.path }),
    joinPath: () => ({}),
  },
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return fakeVscode;
  return originalLoad.call(this, request, parent, isMain);
};
const { DiffTreeDataProvider, FolderItem, MessageItem } = require(
  path.join(buildDir, 'tree')
);
Module._load = originalLoad;

const ENTRY_A = { relPath: 'src/a.txt', status: 'localOnly', localSize: 1, localMtime: 1 };
const ENTRY_B = {
  relPath: 'src/b.txt',
  status: 'modified',
  localSize: 2,
  remoteSize: 3,
  localMtime: 2,
  remoteMtime: 2,
};

test('patches refresh only affected folders and keep the tree consistent', () => {
  const provider = new DiffTreeDataProvider();
  provider.setResult([ENTRY_A]);

  const fired = [];
  const decorations = [];
  provider.onDidChangeTreeData((element) => fired.push(element));
  provider.onDidChangeFileDecorations((uris) => decorations.push(uris));

  provider.applyPatch({
    added: [ENTRY_B],
    updated: [],
    removed: [],
    remoteChanged: ['src/b.txt'],
  });

  assert.ok(fired.length > 0);
  assert.ok(fired.every((element) => element instanceof FolderItem));
  const ids = fired.map((element) => element.toTreeItem().id).sort();
  assert.deepEqual(ids, ['folder:v2:src', 'root:folder:v2:']);

  const srcItem = fired.find((element) => element.toTreeItem().id === 'folder:v2:src');
  const children = provider.getChildren(srcItem);
  assert.deepEqual(
    children.map((child) => child.entry.relPath),
    ['src/a.txt', 'src/b.txt']
  );

  const uris = decorations[0];
  assert.deepEqual(
    uris.map((uri) => uri.path).sort(),
    ['/src/b.txt']
  );
  assert.ok(uris.every((uri) => uri.scheme === 'vrd-file'));
});

test('removing the last entries shows the empty message and adding them back restores the tree', () => {
  const provider = new DiffTreeDataProvider();
  provider.setResult([ENTRY_A, ENTRY_B]);

  provider.applyPatch({
    added: [],
    updated: [],
    removed: ['src/a.txt', 'src/b.txt'],
    remoteChanged: ['src/b.txt'],
  });

  let roots = provider.getChildren();
  assert.equal(roots.length, 1);
  assert.ok(roots[0] instanceof MessageItem);

  const fired = [];
  provider.onDidChangeTreeData((element) => fired.push(element));
  provider.applyPatch({
    added: [ENTRY_A],
    updated: [],
    removed: [],
    remoteChanged: [],
  });

  assert.deepEqual(fired, [undefined]);
  roots = provider.getChildren();
  assert.equal(roots.length, 1);
  assert.ok(roots[0] instanceof FolderItem);
  const [srcFolder] = provider.getChildren(roots[0]);
  const children = provider.getChildren(srcFolder);
  assert.equal(children.length, 1);
  assert.equal(children[0].entry.relPath, 'src/a.txt');
});

test('metadata updates replace the entry and invalidate its decoration', () => {
  const provider = new DiffTreeDataProvider();
  provider.setResult([ENTRY_B]);
  const decorations = [];
  provider.onDidChangeFileDecorations((uris) => decorations.push(uris));

  provider.applyPatch({
    added: [],
    updated: [{ ...ENTRY_B, status: 'localOnly', remoteSize: undefined, remoteMtime: undefined }],
    removed: [],
    remoteChanged: ['src/b.txt'],
  });

  assert.deepEqual(decorations.at(-1).map((uri) => uri.path), ['/src/b.txt']);
  const root = provider.getChildren()[0];
  const [srcFolder] = provider.getChildren(root);
  const [file] = provider.getChildren(srcFolder);
  assert.equal(file.entry.status, 'localOnly');
});

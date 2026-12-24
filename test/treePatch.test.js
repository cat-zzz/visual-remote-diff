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

test('children requested through a stale folder element reflect removals', () => {
  const provider = new DiffTreeDataProvider();
  provider.setResult([ENTRY_A, ENTRY_B]);

  const rootBefore = provider.getChildren()[0];
  const srcBefore = provider.getChildren(rootBefore)[0];
  assert.deepEqual(
    provider.getChildren(srcBefore).map((child) => child.entry.relPath),
    ['src/a.txt', 'src/b.txt']
  );

  provider.applyPatch({
    added: [],
    updated: [],
    removed: ['src/a.txt'],
    remoteChanged: ['src/a.txt'],
  });

  // VS Code may call getChildren with the element instance it cached earlier.
  const rootChildren = provider.getChildren(rootBefore);
  assert.equal(rootChildren.length, 1);
  const children = provider.getChildren(srcBefore);
  assert.deepEqual(
    children.map((child) => child.entry.relPath),
    ['src/b.txt']
  );
});

test('root children requested through a stale element hide removed folders', () => {
  const provider = new DiffTreeDataProvider();
  provider.setResult([ENTRY_A]);

  const rootBefore = provider.getChildren()[0];
  assert.equal(provider.getChildren(rootBefore).length, 1);

  provider.applyPatch({
    added: [],
    updated: [],
    removed: ['src/a.txt'],
    remoteChanged: ['src/a.txt'],
  });

  const roots = provider.getChildren();
  assert.equal(roots.length, 1);
  assert.ok(roots[0] instanceof MessageItem);
  // The stale element no longer resolves to a folder in the current model.
  assert.deepEqual(provider.getChildren(rootBefore), []);
});

test('removing entries refreshes the same cached folder elements incrementally', () => {
  const provider = new DiffTreeDataProvider();
  provider.setResult([ENTRY_A, ENTRY_B]);

  const rootBefore = provider.getChildren()[0];
  const srcBefore = provider.getChildren(rootBefore)[0];
  const fired = [];
  provider.onDidChangeTreeData((element) => fired.push(element));

  provider.applyPatch({
    added: [],
    updated: [],
    removed: ['src/a.txt'],
    remoteChanged: ['src/a.txt'],
  });

  // The fired elements must be the exact instances VS Code already knows.
  assert.equal(fired.length, 2);
  assert.ok(fired.includes(rootBefore));
  assert.ok(fired.includes(srcBefore));
  assert.equal(fired[0], rootBefore);

  const rootAfter = provider.getChildren()[0];
  const srcAfter = provider.getChildren(rootAfter)[0];
  assert.equal(rootAfter, rootBefore);
  assert.equal(srcAfter, srcBefore);
  assert.deepEqual(
    provider.getChildren(srcAfter).map((child) => child.entry.relPath),
    ['src/b.txt']
  );
});

test('updated entries refresh cached folders and update status, stats and decorations', () => {
  const provider = new DiffTreeDataProvider();
  provider.setResult([ENTRY_B]);

  const rootBefore = provider.getChildren()[0];
  const srcBefore = provider.getChildren(rootBefore)[0];
  const fired = [];
  const decorations = [];
  provider.onDidChangeTreeData((element) => fired.push(element));
  provider.onDidChangeFileDecorations((uris) => decorations.push(uris));

  const updated = {
    ...ENTRY_B,
    status: 'remoteOnly',
    localSize: undefined,
    localMtime: undefined,
    remoteSize: 9,
    remoteMtime: 20,
  };
  provider.applyPatch({
    added: [],
    updated: [updated],
    removed: [],
    remoteChanged: ['src/b.txt'],
  });

  assert.equal(fired.length, 2);
  assert.equal(fired[0], rootBefore);
  assert.ok(fired.includes(srcBefore));
  assert.ok(fired.every((element) => element !== undefined));
  assert.equal(srcBefore.model.stats.total, 1);
  assert.equal(srcBefore.model.stats.modified, 0);
  assert.equal(srcBefore.model.stats.remoteOnly, 1);

  const [file] = provider.getChildren(srcBefore);
  assert.equal(file.entry.status, 'remoteOnly');
  assert.equal(file.entry.remoteSize, 9);
  assert.equal(file.toTreeItem().contextValue, 'diffFile.remoteOnly');
  assert.deepEqual(
    decorations.at(-1).map((uri) => uri.path),
    ['/src/b.txt']
  );
});

test('removing the only file in a folder hides the folder from the cached root', () => {
  const provider = new DiffTreeDataProvider();
  const ENTRY_C = { relPath: 'docs/c.txt', status: 'remoteOnly', remoteSize: 1, remoteMtime: 1 };
  provider.setResult([ENTRY_A, ENTRY_C]);

  const rootBefore = provider.getChildren()[0];
  const folderBefore = provider.getChildren(rootBefore).find((item) => item.model.relPath === 'src');
  assert.ok(folderBefore);
  const fired = [];
  provider.onDidChangeTreeData((element) => fired.push(element));

  provider.applyPatch({
    added: [],
    updated: [],
    removed: ['src/a.txt'],
    remoteChanged: ['src/a.txt'],
  });

  assert.deepEqual(fired, [rootBefore]);
  const foldersAfter = provider.getChildren(rootBefore);
  assert.deepEqual(
    foldersAfter.map((item) => item.model.relPath),
    ['docs']
  );
  assert.equal(rootBefore.model.stats.total, 1);
  assert.deepEqual(provider.getChildren(folderBefore), []);
});

test('a combined patch applies updated and removed entries in one incremental refresh', () => {
  const provider = new DiffTreeDataProvider();
  const ENTRY_C = { relPath: 'src/c.txt', status: 'localOnly', localSize: 1, localMtime: 1 };
  provider.setResult([ENTRY_A, ENTRY_B, ENTRY_C]);

  const rootBefore = provider.getChildren()[0];
  const srcBefore = provider.getChildren(rootBefore)[0];
  const fired = [];
  provider.onDidChangeTreeData((element) => fired.push(element));

  provider.applyPatch({
    added: [],
    updated: [{ ...ENTRY_A, status: 'modified', remoteSize: 4, remoteMtime: 5 }],
    removed: ['src/b.txt'],
    remoteChanged: ['src/a.txt', 'src/b.txt'],
  });

  assert.equal(fired.length, 2);
  assert.equal(fired[0], rootBefore);
  assert.equal(fired[1], srcBefore);
  assert.equal(srcBefore.model.stats.total, 2);
  assert.equal(srcBefore.model.stats.modified, 1);
  assert.equal(srcBefore.model.stats.localOnly, 1);
  const children = provider.getChildren(srcBefore);
  assert.deepEqual(children.map((child) => child.entry.relPath), ['src/a.txt', 'src/c.txt']);
  assert.equal(children[0].entry.status, 'modified');
  assert.equal(children[0].entry.remoteSize, 4);

  // Cached folder instances stay stable across the patch.
  assert.equal(provider.getChildren()[0], rootBefore);
  assert.equal(provider.getChildren(rootBefore)[0], srcBefore);
});

test('root folder uses diffFolder.root contextValue while child folders use diffFolder', () => {
  const provider = new DiffTreeDataProvider();
  provider.setResult([ENTRY_A]);

  const [root] = provider.getChildren();
  assert.equal(root.toTreeItem().contextValue, 'diffFolder.root');

  const [src] = provider.getChildren(root);
  assert.equal(src.toTreeItem().contextValue, 'diffFolder');
});

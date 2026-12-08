import type { DiffEntry, DiffStatus } from './types';

export interface FolderStats {
  total: number;
  modified: number;
  localOnly: number;
  remoteOnly: number;
}

export interface FolderModel {
  kind: 'folder';
  name: string;
  relPath: string;
  folders: FolderModel[];
  files: DiffEntry[];
  stats: FolderStats;
}

export interface TreeModel {
  folders: FolderModel[];
  files: DiffEntry[];
  stats: FolderStats;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function emptyStats(): FolderStats {
  return { total: 0, modified: 0, localOnly: 0, remoteOnly: 0 };
}

export function emptyTreeModel(): TreeModel {
  return { folders: [], files: [], stats: emptyStats() };
}

function addStatus(stats: FolderStats, status: DiffStatus): void {
  stats.total++;
  if (status === 'modified') {
    stats.modified++;
  } else if (status === 'localOnly') {
    stats.localOnly++;
  } else {
    stats.remoteOnly++;
  }
}

interface MutableFolder {
  name: string;
  relPath: string;
  folders: Map<string, MutableFolder>;
  files: DiffEntry[];
  stats: FolderStats;
}

function createFolder(name: string, relPath: string): MutableFolder {
  return { name, relPath, folders: new Map(), files: [], stats: emptyStats() };
}

function baseName(relPath: string): string {
  const index = relPath.lastIndexOf('/');
  return index === -1 ? relPath : relPath.slice(index + 1);
}

function convert(folder: MutableFolder): FolderModel {
  const folders = Array.from(folder.folders.values())
    .map(convert)
    .sort((a, b) => collator.compare(a.name, b.name));
  const files = [...folder.files].sort(
    (a, b) => collator.compare(baseName(a.relPath), baseName(b.relPath)) || collator.compare(a.relPath, b.relPath)
  );
  return {
    kind: 'folder',
    name: folder.name,
    relPath: folder.relPath,
    folders,
    files,
    stats: folder.stats,
  };
}

/** Returns the entries inside a folder, including its own file entries and all descendants. */
export function entriesUnderFolder(entries: readonly DiffEntry[], relPath: string): DiffEntry[] {
  if (!relPath) {
    return [...entries];
  }
  const prefix = `${relPath}/`;
  return entries.filter(
    (entry) => entry.relPath === relPath || entry.relPath.startsWith(prefix)
  );
}

/** Builds the folder hierarchy for the tree view from a flat diff list. */
export function buildTreeModel(entries: readonly DiffEntry[]): TreeModel {
  const root = createFolder('', '');

  for (const entry of entries) {
    const parts = entry.relPath.split('/').filter(Boolean);
    if (parts.length === 0) {
      continue;
    }
    addStatus(root.stats, entry.status);
    let current = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const name = parts[i];
      const relPath = current.relPath ? `${current.relPath}/${name}` : name;
      let child = current.folders.get(name);
      if (!child) {
        child = createFolder(name, relPath);
        current.folders.set(name, child);
      }
      addStatus(child.stats, entry.status);
      current = child;
    }
    current.files.push(entry);
  }

  const converted = convert(root);
  return { folders: converted.folders, files: converted.files, stats: converted.stats };
}

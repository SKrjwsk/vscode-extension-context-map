'use strict';
// FileSource contract: { listDir(dir), readBytes(path), stat(path) } (all async).
// Paths are relative to the workspace folder, '/'-separated; '' is the root.
// listDir returns [{ name, type: 'file' | 'dir' | 'symlink' }]; stat returns { size, mtime, type }.
// The extension implements it over vscode.workspace.fs; this file has the two adapters used by tests.

const fs = require('fs');
const nodePath = require('path');

function typeOfDirent(dirent) {
  if (dirent.isSymbolicLink()) {
    return 'symlink';
  }
  if (dirent.isDirectory()) {
    return 'dir';
  }
  return dirent.isFile() ? 'file' : 'other';
}

function typeOfStats(stats) {
  if (stats.isSymbolicLink()) {
    return 'symlink';
  }
  if (stats.isDirectory()) {
    return 'dir';
  }
  return stats.isFile() ? 'file' : 'other';
}

// Node `fs` adapter. Uses lstat semantics: symlinks are reported, never followed.
function createNodeFileSource(rootDirectory) {
  const absolute = (relativePath) => nodePath.join(rootDirectory, ...relativePath.split('/').filter(Boolean));
  return {
    async listDir(directory) {
      const dirents = await fs.promises.readdir(absolute(directory), { withFileTypes: true });
      const entries = [];
      for (const dirent of dirents) {
        const type = typeOfDirent(dirent);
        if (type !== 'other') {
          entries.push({ name: dirent.name, type });
        }
      }
      return entries;
    },
    async readBytes(path) {
      return fs.promises.readFile(absolute(path));
    },
    async stat(path) {
      const stats = await fs.promises.lstat(absolute(path));
      return { size: stats.size, mtime: stats.mtimeMs, type: typeOfStats(stats) };
    },
  };
}

function notFound(path) {
  const error = new Error(`ENOENT: no such file or directory, '${path}'`);
  error.code = 'ENOENT';
  return error;
}

function parentDirectories(path) {
  const segments = path.split('/');
  const parents = [];
  for (let i = 0; i < segments.length - 1; i++) {
    parents.push(segments.slice(0, i + 1).join('/'));
  }
  return parents;
}

function waitForEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

// In-memory adapter. `files` maps path -> string | Uint8Array.
// options: symlinks (paths reported as symlinks), unreadable (readBytes fails), unlistable (listDir fails).
// `source.calls` records what the scan touched: { listed, read, maxConcurrentReads }.
function createMemoryFileSource(files, options = {}) {
  const symlinks = new Set(options.symlinks || []);
  const unreadable = new Set(options.unreadable || []);
  const unlistable = new Set(options.unlistable || []);
  const encoder = new TextEncoder();
  const content = new Map();
  const typeByPath = new Map();
  const childrenByDir = new Map([['', new Set()]]);

  const addChild = (path) => {
    const slash = path.lastIndexOf('/');
    childrenByDir.get(slash < 0 ? '' : path.slice(0, slash)).add(path);
  };

  const register = (path, type) => {
    parentDirectories(path).forEach((directory) => {
      typeByPath.set(directory, symlinks.has(directory) ? 'symlink' : 'dir');
      childrenByDir.set(directory, childrenByDir.get(directory) || new Set());
      addChild(directory);
    });
    typeByPath.set(path, type);
    addChild(path);
  };

  for (const [path, value] of Object.entries(files)) {
    content.set(path, typeof value === 'string' ? encoder.encode(value) : value);
    register(path, symlinks.has(path) ? 'symlink' : 'file');
  }
  for (const path of symlinks) {
    if (!typeByPath.has(path)) {
      register(path, 'symlink');
    }
  }

  const calls = { listed: [], read: [], maxConcurrentReads: 0 };
  let activeReads = 0;

  return {
    calls,
    async listDir(directory) {
      calls.listed.push(directory);
      if (unlistable.has(directory) || !childrenByDir.has(directory)) {
        throw notFound(directory);
      }
      return [...childrenByDir.get(directory)].map((path) => ({
        name: path.slice(path.lastIndexOf('/') + 1),
        type: typeByPath.get(path),
      }));
    },
    async readBytes(path) {
      calls.read.push(path);
      activeReads++;
      calls.maxConcurrentReads = Math.max(calls.maxConcurrentReads, activeReads);
      await waitForEventLoop();
      activeReads--;
      if (unreadable.has(path) || !content.has(path)) {
        throw notFound(path);
      }
      return content.get(path);
    },
    async stat(path) {
      if (!typeByPath.has(path)) {
        throw notFound(path);
      }
      const bytes = content.get(path);
      return { size: bytes ? bytes.length : 0, mtime: 0, type: typeByPath.get(path) };
    },
  };
}

module.exports = { createNodeFileSource, createMemoryFileSource };

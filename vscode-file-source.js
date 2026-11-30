'use strict';
// FileSource (see lib/file-source.js) over vscode.workspace.fs, so remote and virtual
// file systems work. Symlinks are reported as such and never followed.
const vscode = require('vscode');

const SYMLINK_FLAG = vscode.FileType.SymbolicLink;

function typeOfFileType(fileType) {
  if (fileType & SYMLINK_FLAG) {
    return 'symlink';
  }
  if (fileType & vscode.FileType.Directory) {
    return 'dir';
  }
  return fileType & vscode.FileType.File ? 'file' : 'other';
}

function uriForPath(rootUri, relativePath) {
  const segments = relativePath.split('/').filter(Boolean);
  return segments.length === 0 ? rootUri : vscode.Uri.joinPath(rootUri, ...segments);
}

// Path of `uri` relative to `rootUri` with '/' separators, or null when it is not inside the root.
function relativePathOf(rootUri, uri) {
  if (uri.scheme !== rootUri.scheme || uri.authority !== rootUri.authority) {
    return null;
  }
  const rootPath = rootUri.path.endsWith('/') ? rootUri.path : rootUri.path + '/';
  if (!uri.path.startsWith(rootPath)) {
    return null;
  }
  return uri.path.slice(rootPath.length);
}

// `skipPaths`: relative folder paths that are invisible to the scan (workspace folders nested in this one).
function createVscodeFileSource(rootUri, skipPaths = []) {
  const skipped = new Set(skipPaths);
  return {
    async listDir(directory) {
      const listing = await vscode.workspace.fs.readDirectory(uriForPath(rootUri, directory));
      const entries = [];
      for (const [name, fileType] of listing) {
        const type = typeOfFileType(fileType);
        if (type === 'other') {
          continue;
        }
        if (skipped.size > 0 && skipped.has(directory === '' ? name : directory + '/' + name)) {
          continue;
        }
        entries.push({ name, type });
      }
      return entries;
    },
    async readBytes(path) {
      return vscode.workspace.fs.readFile(uriForPath(rootUri, path));
    },
    async stat(path) {
      const stat = await vscode.workspace.fs.stat(uriForPath(rootUri, path));
      return { size: stat.size, mtime: stat.mtime, type: typeOfFileType(stat.type) };
    },
  };
}

module.exports = { createVscodeFileSource, uriForPath, relativePathOf };

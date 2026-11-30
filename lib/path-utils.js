'use strict';
// Path helpers shared by scan, parse and graph. Paths are relative, '/'-separated.

const MARKDOWN_EXTENSION = /\.(md|markdown)$/i;

// Matching key: NFC-normalised and lower-cased, so matching is case-insensitive on every OS.
function toKey(text) {
  return text.normalize('NFC').toLowerCase();
}

function isMarkdownPath(path) {
  return MARKDOWN_EXTENSION.test(path);
}

function stripMarkdownExtension(path) {
  return path.replace(MARKDOWN_EXTENSION, '');
}

function baseName(path) {
  return path.slice(path.lastIndexOf('/') + 1);
}

function dirName(path) {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}

function fileStem(path) {
  return stripMarkdownExtension(baseName(path));
}

function joinPath(directory, relativePath) {
  return directory === '' ? relativePath : directory + '/' + relativePath;
}

// Resolves '.', '..' and empty segments. Returns null when the path leaves the root.
function normalizePath(path) {
  const segments = [];
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (segments.length === 0) {
        return null;
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join('/');
}

function comparePaths(a, b) {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

module.exports = {
  toKey,
  isMarkdownPath,
  stripMarkdownExtension,
  baseName,
  dirName,
  fileStem,
  joinPath,
  normalizePath,
  comparePaths,
};

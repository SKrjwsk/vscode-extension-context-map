'use strict';
// Lists and loads the Markdown notes of one workspace folder through a FileSource.
// Async, chunked (yields to the event loop every YIELD_EVERY entries and whenever a stretch of work
// reaches MAX_SYNC_MS, see lib/time-slice.js), cancellable. Excludes are applied before descending,
// symlinks are never followed, files over maxFileSizeKb are listed but not read.
// `.contextmapignore` files are read when the walk enters their folder; an ignored folder is never listed.

const { compileGlobs, matchesAnyGlob } = require('./glob');
const { normalizeSettings } = require('./settings');
const { isMarkdownPath, joinPath } = require('./path-utils');
const { extendLayers, isIgnored } = require('./ignore-file');
const { createTimeSlice } = require('./time-slice');

const MAX_CONCURRENT_READS = 4;
const YIELD_EVERY = 50;

function errorMessage(error) {
  return error && error.message ? error.message : String(error);
}

function createRuntime(runtime) {
  const signal = runtime.signal;
  const timeSlice = createTimeSlice(runtime.yieldFn ? { yieldFn: runtime.yieldFn } : {});
  let processed = 0;
  return {
    isCancelled: () => Boolean(signal && signal.aborted),
    // Counts one unit of work; returns a promise to await every YIELD_EVERY units or when the slice
    // is used up, otherwise null, so a walk over many entries does not pay for a promise per entry.
    tick() {
      processed++;
      return processed % YIELD_EVERY === 0 ? timeSlice.yieldNow() : timeSlice.pause();
    },
    // Time only: for loops inside one unit of work (many slow patterns on one path).
    pause: timeSlice.pause,
  };
}

// True when the path is left out by contextMap.exclude, contextMap.include (files only) or an ignore file.
async function isSkipped(path, isDirectory, layers, matchers, runtime) {
  if (await matchesAnyGlob(matchers.exclude, path, runtime.pause)) {
    return true;
  }
  if (!isDirectory && !(await matchesAnyGlob(matchers.include, path, runtime.pause))) {
    return true;
  }
  return isIgnored(layers, path, isDirectory, runtime.pause);
}

function byName(a, b) {
  if (a.name < b.name) {
    return -1;
  }
  return a.name > b.name ? 1 : 0;
}

// Depth-first walk in sorted order, so the same folder always yields the same notes
// and a maxFiles cut is deterministic. One note past the limit proves the scan is partial.
// Only folders and Markdown files are sorted and glob-matched; every other entry is skipped
// by a cheap type or extension check, which is what makes folders full of generated files cheap.
async function listNotePaths(fileSource, settings, runtime, matchers) {
  const paths = [];
  const folderErrors = [];
  const ignoreProblems = [];
  const pending = [{ directory: '', layers: [] }];

  while (pending.length > 0) {
    const { directory, layers: inheritedLayers } = pending.pop();
    let entries;
    try {
      entries = await fileSource.listDir(directory);
    } catch (error) {
      folderErrors.push({ path: directory, message: errorMessage(error) });
      continue;
    }

    const subdirectories = [];
    const markdownFiles = [];
    for (const entry of entries) {
      if (runtime.isCancelled()) {
        return { paths, folderErrors, ignoreProblems, truncated: false, cancelled: true };
      }
      const pause = runtime.tick();
      if (pause) {
        await pause;
      }

      if (entry.type === 'dir') {
        subdirectories.push(entry);
      } else if (entry.type === 'file' && isMarkdownPath(entry.name)) {
        markdownFiles.push(entry);
      }
    }

    const layers = settings.useIgnoreFiles
      ? await extendLayers(fileSource, directory, entries, inheritedLayers, (message) => ignoreProblems.push(message))
      : inheritedLayers;

    // Notes of this folder come before its subfolders, each group in name order.
    for (const entry of markdownFiles.sort(byName)) {
      const path = joinPath(directory, entry.name);
      if (await isSkipped(path, false, layers, matchers, runtime)) {
        continue;
      }
      if (paths.length >= settings.maxFiles) {
        return { paths, folderErrors, ignoreProblems, truncated: true, cancelled: false };
      }
      paths.push(path);
    }

    const subdirectoryPaths = [];
    for (const entry of subdirectories.sort(byName)) {
      const path = joinPath(directory, entry.name);
      if (!(await isSkipped(path, true, layers, matchers, runtime))) {
        subdirectoryPaths.push(path);
      }
    }
    for (let i = subdirectoryPaths.length - 1; i >= 0; i--) {
      pending.push({ directory: subdirectoryPaths[i], layers });
    }
  }
  return { paths, folderErrors, ignoreProblems, truncated: false, cancelled: false };
}

// Returns { path, size, mtime, bytes, warning }, or null when the path stopped being a regular file.
async function loadEntry(fileSource, path, maxFileSizeKb) {
  let info;
  try {
    info = await fileSource.stat(path);
  } catch (error) {
    return { path, size: 0, mtime: 0, bytes: null, warning: `Cannot read file information: ${errorMessage(error)}` };
  }
  if (info.type !== 'file') {
    return null;
  }
  if (info.size > maxFileSizeKb * 1024) {
    return { path, size: info.size, mtime: info.mtime, bytes: null, warning: `File is larger than ${maxFileSizeKb} KB; not parsed` };
  }
  try {
    const bytes = await fileSource.readBytes(path);
    return { path, size: info.size, mtime: info.mtime, bytes, warning: null };
  } catch (error) {
    return { path, size: info.size, mtime: info.mtime, bytes: null, warning: `Cannot read file: ${errorMessage(error)}` };
  }
}

async function loadEntries(fileSource, paths, settings, runtime) {
  const entries = new Array(paths.length).fill(null);
  let nextIndex = 0;

  async function worker() {
    while (!runtime.isCancelled()) {
      const index = nextIndex++;
      if (index >= paths.length) {
        return;
      }
      entries[index] = await loadEntry(fileSource, paths[index], settings.maxFileSizeKb);
      await runtime.tick();
    }
  }

  const workers = Array.from({ length: Math.min(MAX_CONCURRENT_READS, paths.length) }, worker);
  await Promise.all(workers);
  return entries.filter((entry) => entry !== null);
}

// settings: contextMap.* values (normalised here). runtime: { signal, yieldFn } (both optional).
// Returns { entries, complete, cancelled, folderErrors, ignoreProblems }; `complete` is false when maxFiles stopped
// the scan or the scan was cancelled.
async function scanFolder(fileSource, settings, runtime = {}) {
  const normalized = normalizeSettings(settings);
  const scanRuntime = createRuntime(runtime);
  const matchers = { exclude: compileGlobs(normalized.exclude), include: compileGlobs(normalized.include) };

  const listing = await listNotePaths(fileSource, normalized, scanRuntime, matchers);
  if (listing.cancelled) {
    return { entries: [], complete: false, cancelled: true, folderErrors: listing.folderErrors, ignoreProblems: listing.ignoreProblems };
  }

  const entries = await loadEntries(fileSource, listing.paths, normalized, scanRuntime);
  const cancelled = scanRuntime.isCancelled();
  return {
    entries: cancelled ? [] : entries,
    complete: !listing.truncated && !cancelled,
    cancelled,
    folderErrors: listing.folderErrors,
    ignoreProblems: listing.ignoreProblems,
  };
}

module.exports = { scanFolder, loadEntry, MAX_CONCURRENT_READS, YIELD_EVERY };

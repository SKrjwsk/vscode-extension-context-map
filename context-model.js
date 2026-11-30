'use strict';
// Shared model: scans every workspace folder once, keeps parse results per note, recomputes the
// graph and the issues, and notifies the views only when what they show has changed.
const vscode = require('vscode');
const { scanFolder, loadEntry } = require('./lib/scan');
const { parseNote } = require('./lib/parse');
const { buildGraph, dropExistingDeadLinks } = require('./lib/graph');
const { computeIssues } = require('./lib/rules');
const { normalizeSettings, RULE_NAMES } = require('./lib/settings');
const { compileGlobs, matchesAnyGlob } = require('./lib/glob');
const { isMarkdownPath, baseName } = require('./lib/path-utils');
const { IGNORE_FILE_NAME, createIgnoreLookup } = require('./lib/ignore-file');
const { createRingBuffer, MAX_WATCHER_EVENTS, MAX_DURATIONS } = require('./lib/stats');
const { createTimeSlice } = require('./lib/time-slice');
const { performance } = require('perf_hooks');
const { createVscodeFileSource, relativePathOf } = require('./vscode-file-source');

const DEBOUNCE_MS = 500;
// Continuous writes keep restarting the debounce timer; after this long the queue is flushed anyway.
const DEBOUNCE_MAX_WAIT_MS = 3000;
// A created folder is listed to find the notes inside it; a bigger tree is left to a full scan.
const MAX_FOLDERS_WALKED = 2000;
const SETTING_KEYS = [
  'include',
  'exclude',
  'groupDepth',
  'descriptionField',
  'indexFileNames',
  'orphanIgnore',
  'requiredFields',
  'pathLinks',
  'maxFiles',
  'maxFileSizeKb',
  'useIgnoreFiles',
];
// descriptionField is read while parsing, so a change needs the files again (SPEC lists the others)
const FULL_SCAN_KEYS = ['include', 'exclude', 'groupDepth', 'descriptionField', 'maxFiles', 'maxFileSizeKb', 'useIgnoreFiles'];
const MISSING_FILE_CODES = new Set(['FileNotFound', 'ENOENT']);

function emptyChanges() {
  // files: Markdown paths; removed: deleted paths that may be folders; added: created paths that may be folders;
  // ignoreFiles: created, changed or deleted ignore files (unless excluded, only a full scan knows what they now hide)
  return { files: new Set(), removed: new Set(), added: new Set(), ignoreFiles: new Set() };
}

function hasChanges(changes) {
  return changes.files.size > 0 || changes.removed.size > 0 || changes.added.size > 0 || changes.ignoreFiles.size > 0;
}

function mergeChanges(target, source) {
  source.files.forEach((path) => target.files.add(path));
  source.removed.forEach((path) => target.removed.add(path));
  source.added.forEach((path) => target.added.add(path));
  source.ignoreFiles.forEach((path) => target.ignoreFiles.add(path));
}

// Time to wait before the next flush: the usual debounce, shortened so that the oldest queued
// change never waits longer than maxWaitMs in total.
function debounceDelay({ debounceMs, maxWaitMs, firstQueuedAt, now }) {
  return Math.max(0, Math.min(debounceMs, maxWaitMs - (now - firstQueuedAt)));
}

// The nearest folder of `path` (not the path itself) that is in `folders`, or null.
function removedAncestorOf(path, folders) {
  const segments = path.split('/');
  for (let length = 1; length < segments.length; length++) {
    const folder = segments.slice(0, length).join('/');
    if (folders.has(folder)) {
      return folder;
    }
  }
  return null;
}

function linkCountOf(record) {
  return record ? record.note.links.length : 0;
}

function describeChange(path, before, after, milliseconds) {
  const kind = !before ? 'created' : !after ? 'deleted' : 'changed';
  return { path, kind, ms: roundMilliseconds(milliseconds), linkDelta: linkCountOf(after) - linkCountOf(before), notes: 1 };
}

function roundMilliseconds(milliseconds) {
  return Math.round(milliseconds * 10) / 10;
}

async function isMissing(source, path) {
  try {
    await source.stat(path);
    return false;
  } catch (error) {
    return MISSING_FILE_CODES.has(error && error.code);
  }
}

function readRawSettings(folderUri) {
  const config = vscode.workspace.getConfiguration('contextMap', folderUri);
  const raw = { rules: {} };
  for (const key of SETTING_KEYS) {
    raw[key] = config.get(key);
  }
  for (const rule of RULE_NAMES) {
    raw.rules[rule] = config.get(`rules.${rule}`);
  }
  return raw;
}

// Compares two normalised settings objects: 'full' (rescan), 'recompute' (from the cache) or 'none'.
function decideRefresh(previous, next) {
  const differs = (key) => JSON.stringify(previous[key]) !== JSON.stringify(next[key]);
  if (FULL_SCAN_KEYS.some(differs)) {
    return 'full';
  }
  return JSON.stringify(previous) === JSON.stringify(next) ? 'none' : 'recompute';
}

function makeRecord(entry, settings) {
  return {
    size: entry.size,
    mtime: entry.mtime,
    descriptionField: settings.descriptionField,
    parsedFromBytes: entry.bytes !== null && entry.bytes !== undefined,
    note: parseNote(entry, settings),
  };
}

// Whole epoch milliseconds (some file systems report fractions), or null when the file system gave none (a failed stat leaves 0).
function modificationTimeOf(record) {
  return Number.isFinite(record.mtime) && record.mtime > 0 ? Math.round(record.mtime) : null;
}

function isUnchanged(record, info, settings) {
  return (
    record !== undefined &&
    record.parsedFromBytes &&
    record.size === info.size &&
    record.mtime === info.mtime &&
    record.descriptionField === settings.descriptionField
  );
}

// The full scan never enters a symlinked folder; a watcher event can still name a file below one
// (for example a note saved in the editor through the link), and it must not be read either.
async function isInsideSymlinkedFolder(source, path) {
  const segments = path.split('/');
  for (let length = 1; length < segments.length; length++) {
    let info;
    try {
      info = await source.stat(segments.slice(0, length).join('/'));
    } catch (error) {
      return false;
    }
    if (info.type === 'symlink') {
      return true;
    }
  }
  return false;
}

class ContextModel {
  constructor({ output, debounceMs = DEBOUNCE_MS, maxWaitMs = DEBOUNCE_MAX_WAIT_MS } = {}) {
    this._output = output;
    this._debounceMs = debounceMs;
    this._maxWaitMs = maxWaitMs;
    this._firstQueuedAt = null;
    this._emitter = new vscode.EventEmitter();
    this.onDidChange = this._emitter.event;
    this._states = new Map();
    this._subscriptions = [];
    this._started = false;
    this._disposed = false;
    this._running = false;
    this._scanning = false;
    this._currentJob = null;
    this._debounceTimer = null;
    this._lastFingerprint = '';
  }

  // ---------- public ----------

  // Starts watching and scans every workspace folder. Called when a view opens or a command runs.
  start() {
    if (this._started || this._disposed) {
      return;
    }
    this._started = true;
    this._subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => this._syncFolders()),
      vscode.workspace.onDidChangeConfiguration((event) => this._onConfigurationChanged(event))
    );
    this._syncFolders();
  }

  // Full scan of every folder: watchers can miss events on network and remote file systems.
  refresh() {
    this.start();
    for (const state of this._states.values()) {
      this._requestFull(state);
    }
    this._schedule();
  }

  scanFolder(key) {
    this.start();
    const state = this._states.get(key);
    if (state) {
      this._requestFull(state);
      this._schedule();
    }
  }

  get isScanning() {
    return this._scanning;
  }

  folders() {
    return [...this._states.values()].map((state) => ({
      key: state.key,
      name: state.name,
      uri: state.uri,
      scanned: state.scanned,
      noteCount: state.graph ? state.graph.notes.length : 0,
      complete: state.complete,
      maxFiles: state.settings.maxFiles,
      rules: state.settings.rules,
      issues: state.issues,
      issuesTruncated: state.issuesTruncated,
    }));
  }

  // Snapshot for the graph view: null for an unknown or not yet scanned folder. `revision` changes on
  // every rebuild of the graph, so a view can tell whether it has to redraw.
  graphOf(key) {
    const state = this._states.get(key);
    if (!state || !state.graph) {
      return null;
    }
    return {
      graph: state.graph,
      issues: state.issues,
      rules: state.settings.rules,
      revision: state.revision,
      modified: state.modified,
      maxFiles: state.settings.maxFiles,
      name: state.name,
      uri: state.uri,
      activity: { seq: state.activitySeq, durations: state.durations.toArray(), events: state.events.toArray() },
    };
  }

  issueCount() {
    let count = 0;
    for (const state of this._states.values()) {
      count += state.issues.length;
    }
    return count;
  }

  hasNoNotes() {
    const folders = this.folders();
    return !this._scanning && folders.length > 0 && folders.every((f) => f.scanned && f.noteCount === 0);
  }

  dispose() {
    this._disposed = true;
    if (this._currentJob) {
      this._currentJob.signal.aborted = true;
    }
    clearTimeout(this._debounceTimer);
    for (const state of this._states.values()) {
      state.watcher.dispose();
    }
    this._states.clear();
    this._subscriptions.forEach((subscription) => subscription.dispose());
    this._emitter.dispose();
  }

  // ---------- folders and settings ----------

  _syncFolders() {
    const folders = vscode.workspace.workspaceFolders || [];
    const keys = new Set(folders.map((folder) => folder.uri.toString()));
    for (const state of [...this._states.values()]) {
      if (!keys.has(state.key)) {
        this._removeFolder(state);
      }
    }
    for (const folder of folders) {
      if (!this._states.has(folder.uri.toString())) {
        this._addFolder(folder);
      }
    }
    this._updateNesting();
    this._schedule();
    this._publish();
  }

  _addFolder(folder) {
    const state = {
      key: folder.uri.toString(),
      name: folder.name,
      uri: folder.uri,
      settings: null,
      reported: new Set(),
      nestedPaths: [],
      parsed: new Map(),
      graph: null,
      revision: 0,
      modified: new Map(),
      issues: [],
      issuesTruncated: false,
      complete: true,
      folderErrors: [],
      scanned: false,
      needsFull: true,
      needsRebuild: false,
      pending: emptyChanges(),
      ready: emptyChanges(),
      durations: createRingBuffer(MAX_DURATIONS),
      events: createRingBuffer(MAX_WATCHER_EVENTS),
      activitySeq: 0,
      matchers: null,
      watcher: null,
    };
    state.settings = this._readSettings(state);
    state.watcher = this._createWatcher(state, folder);
    this._states.set(state.key, state);
  }

  _removeFolder(state) {
    if (this._currentJob && this._currentJob.state === state) {
      this._currentJob.signal.aborted = true;
    }
    state.watcher.dispose();
    this._states.delete(state.key);
  }

  _createWatcher(state, folder) {
    // All paths, not only Markdown: deleting or renaming a folder is reported for the folder itself,
    // and the events of the notes inside it may not be delivered.
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/*'));
    watcher.onDidCreate((uri) => this._queueChange(state, uri, 'create'));
    watcher.onDidChange((uri) => this._queueChange(state, uri, 'change'));
    watcher.onDidDelete((uri) => this._queueChange(state, uri, 'delete'));
    return watcher;
  }

  // A workspace folder nested in another one is scanned only as its own folder.
  _updateNesting() {
    for (const state of this._states.values()) {
      const nested = [];
      for (const other of this._states.values()) {
        const relative = other === state ? null : relativePathOf(state.uri, other.uri);
        if (relative) {
          nested.push(relative.replace(/\/+$/, ''));
        }
      }
      if (JSON.stringify(nested) !== JSON.stringify(state.nestedPaths)) {
        state.nestedPaths = nested;
        this._requestFull(state);
      }
    }
  }

  _readSettings(state) {
    return normalizeSettings(readRawSettings(state.uri), (message) => this._reportOnce(state, message));
  }

  // Logs a message once per folder, however often the same scan problem comes back.
  _reportOnce(state, message) {
    if (!state.reported.has(message)) {
      state.reported.add(message);
      this._log(`[${state.name}] ${message}`);
    }
  }

  _onConfigurationChanged(event) {
    for (const state of this._states.values()) {
      if (!event.affectsConfiguration('contextMap', state.uri)) {
        continue;
      }
      const next = this._readSettings(state);
      const decision = decideRefresh(state.settings, next);
      state.settings = next;
      if (decision === 'full') {
        this._requestFull(state);
      } else if (decision === 'recompute') {
        state.needsRebuild = true;
      }
    }
    this._schedule();
  }

  // ---------- watcher events ----------

  _queueChange(state, uri, kind) {
    const path = relativePathOf(state.uri, uri);
    if (path === null || path === '' || !this._recordPending(state, path, kind)) {
      return;
    }
    if (this._firstQueuedAt === null) {
      this._firstQueuedAt = Date.now();
    }
    clearTimeout(this._debounceTimer);
    const delay = debounceDelay({ debounceMs: this._debounceMs, maxWaitMs: this._maxWaitMs, firstQueuedAt: this._firstQueuedAt, now: Date.now() });
    this._debounceTimer = setTimeout(() => this._flushChanges(), delay);
  }

  // Returns false for an event that cannot affect the notes (a changed non-Markdown path). Runs in the
  // watcher callback, so it matches no globs: hostile exclude globs over a deep path take far longer
  // than one event may block. The incremental update drops the excluded paths and yields while matching.
  _recordPending(state, path, kind) {
    if (baseName(path) === IGNORE_FILE_NAME) {
      if (!state.settings.useIgnoreFiles) {
        return false;
      }
      state.pending.ignoreFiles.add(path);
      return true;
    }
    if (isMarkdownPath(path)) {
      state.pending.files.add(path);
      if (kind === 'delete') {
        state.pending.removed.add(path); // a folder can be named like a note
      }
      return true;
    }
    if (kind === 'change') {
      return false;
    }
    (kind === 'delete' ? state.pending.removed : state.pending.added).add(path);
    return true;
  }

  _flushChanges() {
    this._firstQueuedAt = null;
    for (const state of this._states.values()) {
      mergeChanges(state.ready, state.pending);
      state.pending = emptyChanges();
    }
    this._schedule();
  }

  // ---------- work queue ----------

  _requestFull(state) {
    state.needsFull = true;
    const job = this._currentJob;
    if (job && job.state === state && job.kind === 'full') {
      job.signal.aborted = true;
    }
  }

  _nextState() {
    for (const state of this._states.values()) {
      if (state.needsFull || state.needsRebuild || hasChanges(state.ready)) {
        return state;
      }
    }
    return null;
  }

  _schedule() {
    if (this._running || this._disposed) {
      return;
    }
    this._running = true;
    this._drain().catch((error) => this._log(`Unexpected error: ${error && error.stack ? error.stack : error}`));
  }

  async _drain() {
    try {
      let state = this._nextState();
      while (state && !this._disposed) {
        await this._process(state);
        state = this._nextState();
      }
    } finally {
      this._running = false;
    }
  }

  async _process(state) {
    try {
      if (state.needsFull) {
        await this._runFullScan(state);
      } else if (hasChanges(state.ready)) {
        await this._runIncremental(state);
      } else if (state.needsRebuild) {
        await this._rebuild(state);
      }
    } catch (error) {
      this._log(`[${state.name}] Failed: ${error && error.message ? error.message : error}`);
    } finally {
      this._scanning = false;
      this._publish();
    }
  }

  // ---------- scanning ----------

  async _runFullScan(state) {
    const signal = { aborted: false };
    this._currentJob = { state, kind: 'full', signal };
    state.needsFull = false;
    state.ready = emptyChanges();
    this._scanning = true;
    this._publish();
    const startedAt = performance.now();
    try {
      const source = createVscodeFileSource(state.uri, state.nestedPaths);
      const result = await scanFolder(source, state.settings, { signal });
      if (result.cancelled) {
        return;
      }
      const parsed = await this._parseEntries(state, result.entries, signal);
      if (parsed === null) {
        return;
      }
      state.parsed = parsed;
      state.complete = result.complete;
      state.folderErrors = result.folderErrors;
      state.scanned = true;
      result.ignoreProblems.forEach((message) => this._reportOnce(state, message));
      result.folderErrors.forEach((error) => this._log(`[${state.name}] Cannot list folder "${error.path}": ${error.message}`));
      await this._rebuild(state);
      this._recordDuration(state, 'full', performance.now() - startedAt);
    } finally {
      this._currentJob = null;
    }
  }

  // Returns Map(path -> record), or null when the scan was cancelled. Yields whenever parsing has
  // taken MAX_SYNC_MS (lib/limits.js), so a run of large notes cannot block the host.
  async _parseEntries(state, entries, signal) {
    const parsed = new Map();
    const { pause } = createTimeSlice();
    for (const entry of entries) {
      if (signal.aborted) {
        return null;
      }
      const cached = state.parsed.get(entry.path);
      const unchanged = isUnchanged(cached, { size: entry.size, mtime: entry.mtime }, state.settings) && entry.bytes;
      parsed.set(entry.path, unchanged ? cached : makeRecord(entry, state.settings));
      const pending = pause();
      if (pending) {
        await pending;
      }
    }
    return parsed;
  }

  async _runIncremental(state) {
    const startedAt = performance.now();
    const changes = state.ready;
    state.ready = emptyChanges();
    const { pause } = createTimeSlice();
    if ((await this._withoutExcluded(state, changes.ignoreFiles, pause)).length > 0) {
      this._requestFull(state);
      return;
    }
    const source = createVscodeFileSource(state.uri, state.nestedPaths);
    const ignores = state.settings.useIgnoreFiles ? createIgnoreLookup(source, (message) => this._reportOnce(state, message)) : null;
    const events = [];
    const removed = await this._withoutExcluded(state, changes.removed, pause);
    let changed = await this._removeDeletedFolders(state, source, removed, events);
    const added = await this._withoutExcluded(state, changes.added, pause);
    (await this._collectNotesInNewFolders(state, source, added, pause)).forEach((path) => changes.files.add(path));
    for (const path of changes.files) {
      changed = (await this._refreshAndDescribe(state, source, ignores, path, events, pause)) || changed;
      if (state.needsFull) {
        return;
      }
    }
    if (state.needsFull) {
      return;
    }
    if (changed || state.needsRebuild) {
      await this._rebuild(state);
    }
    this._recordChanges(state, events, performance.now() - startedAt);
  }

  async _refreshAndDescribe(state, source, ignores, path, events, pause) {
    const before = state.parsed.get(path);
    const startedAt = performance.now();
    const didChange = await this._refreshNote(state, source, ignores, path, pause);
    if (didChange) {
      events.push(describeChange(path, before, state.parsed.get(path), performance.now() - startedAt));
    }
    return didChange;
  }

  // A deleted or renamed folder: drop every note below it in one pass. A path that still exists is
  // skipped (the event was stale); notes that moved are found again through the created folder.
  async _removeDeletedFolders(state, source, candidates, events) {
    const gone = new Set();
    for (const path of candidates) {
      if (await isMissing(source, path)) {
        gone.add(path);
      }
    }
    if (gone.size === 0) {
      return false;
    }
    const startedAt = performance.now();
    const removedByFolder = new Map();
    for (const [path, record] of [...state.parsed]) {
      const folder = removedAncestorOf(path, gone);
      if (folder === null) {
        continue;
      }
      state.parsed.delete(path);
      const entry = removedByFolder.get(folder) || { notes: 0, links: 0 };
      removedByFolder.set(folder, { notes: entry.notes + 1, links: entry.links + linkCountOf(record) });
    }
    const elapsed = performance.now() - startedAt;
    for (const [folder, entry] of removedByFolder) {
      events.push({ path: `${folder}/`, kind: 'deleted', ms: roundMilliseconds(elapsed), linkDelta: -entry.links, notes: entry.notes });
    }
    if (removedByFolder.size > 0 && !state.complete) {
      this._requestFull(state); // see _forgetNote
    }
    return removedByFolder.size > 0;
  }

  // Markdown paths inside newly created folders (a folder created or moved in is reported as one event).
  async _collectNotesInNewFolders(state, source, candidates, pause) {
    const found = [];
    for (const candidate of candidates) {
      if ((await isInsideSymlinkedFolder(source, candidate)) || !(await this._isFolder(source, candidate))) {
        continue;
      }
      if (!(await this._walkFolder(state, source, candidate, found, pause))) {
        this._requestFull(state);
        return [];
      }
    }
    return found;
  }

  async _isFolder(source, path) {
    try {
      return (await source.stat(path)).type === 'dir';
    } catch (error) {
      return false;
    }
  }

  // Appends the Markdown files below `start` (a folder that is not excluded) to `found`. Returns false
  // when the tree is too big. Like the full scan, it matches only the entry itself against the excludes,
  // since the folders above it were matched on the way down.
  async _walkFolder(state, source, start, found, pause) {
    const pending = [start];
    let walked = 0;
    while (pending.length > 0) {
      const folder = pending.pop();
      if (++walked > MAX_FOLDERS_WALKED || found.length > state.settings.maxFiles) {
        return false;
      }
      for (const entry of await this._listFolder(state, source, folder)) {
        const path = `${folder}/${entry.name}`;
        if (entry.type === 'dir' && !(await this._isExcludedEntry(state, path, pause))) {
          pending.push(path);
        } else if (entry.type === 'file' && isMarkdownPath(path)) {
          found.push(path);
        }
        const slice = pause();
        if (slice) {
          await slice;
        }
      }
    }
    return true;
  }

  async _listFolder(state, source, folder) {
    try {
      return await source.listDir(folder);
    } catch (error) {
      this._log(`[${state.name}] Cannot list folder "${folder}": ${error && error.message ? error.message : error}`);
      return [];
    }
  }

  // Re-reads one note unless its fingerprint (size + mtime) is unchanged. Returns true when the cache changed.
  async _refreshNote(state, source, ignores, path, pause) {
    const scannable = await this._isScannable(state, path, pause);
    const hiddenByIgnoreFile = scannable && ignores !== null && (await ignores.isPathIgnored(path));
    if (!scannable || hiddenByIgnoreFile || (await isInsideSymlinkedFolder(source, path))) {
      return this._forgetNote(state, path);
    }
    let info;
    try {
      info = await source.stat(path);
    } catch (error) {
      if (MISSING_FILE_CODES.has(error && error.code)) {
        return this._forgetNote(state, path);
      }
    }
    if (info && info.type !== 'file') {
      return this._forgetNote(state, path);
    }
    const cached = state.parsed.get(path);
    if (info && isUnchanged(cached, info, state.settings)) {
      return false;
    }
    if (!cached && (!state.complete || state.parsed.size >= state.settings.maxFiles)) {
      // whether a new note falls inside the maxFiles cut depends on the listing order: only a full scan knows
      this._requestFull(state);
      return false;
    }
    const entry = await loadEntry(source, path, state.settings.maxFileSizeKb);
    if (entry === null) {
      return this._forgetNote(state, path);
    }
    state.parsed.set(path, makeRecord(entry, state.settings));
    return true;
  }

  _forgetNote(state, path) {
    const removed = state.parsed.delete(path);
    if (removed && !state.complete) {
      // the scan stopped at maxFiles: the next note in listing order now fits, and only a full scan finds it
      this._requestFull(state);
    }
    return removed;
  }

  // Include and exclude globs compiled once per settings object (a settings change replaces the object).
  _matchersOf(state) {
    if (state.matchers === null || state.matchers.settings !== state.settings) {
      state.matchers = {
        settings: state.settings,
        exclude: compileGlobs(state.settings.exclude),
        include: compileGlobs(state.settings.include),
      };
    }
    return state.matchers;
  }

  // Glob matching yields through `pause` (lib/time-slice.js), as in the full scan.
  async _isScannable(state, path, pause) {
    if (!isMarkdownPath(path) || !(await matchesAnyGlob(this._matchersOf(state).include, path, pause))) {
      return false;
    }
    return !(await this._isExcludedPath(state, path, pause));
  }

  // The paths that neither are excluded nor lie in an excluded folder.
  async _withoutExcluded(state, paths, pause) {
    const kept = [];
    for (const path of paths) {
      if (!(await this._isExcludedPath(state, path, pause))) {
        kept.push(path);
      }
    }
    return kept;
  }

  // True for a path (or any folder above it) that the scan skips: excluded by a glob or inside a nested workspace folder.
  async _isExcludedPath(state, path, pause) {
    const segments = path.split('/');
    for (let length = 1; length <= segments.length; length++) {
      if (await this._isExcludedEntry(state, segments.slice(0, length).join('/'), pause)) {
        return true;
      }
    }
    return false;
  }

  // The path itself only, not the folders above it.
  async _isExcludedEntry(state, path, pause) {
    return state.nestedPaths.includes(path) || matchesAnyGlob(this._matchersOf(state).exclude, path, pause);
  }

  // The issues are computed asynchronously (glob rules yield). A settings change during that time sets
  // needsRebuild again, so the flag is cleared first and the next drain recomputes.
  async _rebuild(state) {
    state.needsRebuild = false;
    const notes = [...state.parsed.values()].map((record) => record.note);
    const graph = buildGraph({ rootName: state.name, notes, settings: state.settings, complete: state.complete });
    const source = createVscodeFileSource(state.uri, state.nestedPaths);
    await dropExistingDeadLinks(graph, async (path) => Boolean(await source.stat(path)));
    const modified = new Map([...state.parsed].map(([path, record]) => [path, modificationTimeOf(record)]));
    const { issues, truncated } = await computeIssues(graph, state.settings);
    state.graph = graph;
    state.issues = issues;
    state.issuesTruncated = truncated;
    state.modified = modified;
    state.revision++;
  }

  // ---------- activity shown in the graph tiles ----------

  _recordDuration(state, kind, milliseconds) {
    state.durations.push({ kind, ms: roundMilliseconds(milliseconds), at: Date.now() });
    state.activitySeq++;
  }

  // Called after the rebuild, so the views see the new graph and its activity in one notification.
  _recordChanges(state, events, milliseconds) {
    if (events.length === 0) {
      return;
    }
    const at = Date.now();
    for (const event of events) {
      state.activitySeq++;
      state.events.push({ seq: state.activitySeq, at, ...event });
    }
    this._recordDuration(state, 'change', milliseconds);
  }

  // ---------- notification ----------

  // Views are told only when what they show differs from the last notification. Issues change only in
  // _rebuild, which bumps `revision`, so counters stand in for the issue list (it can be large).
  _publish() {
    const fingerprint = JSON.stringify({
      scanning: this._scanning,
      folders: [...this._states.values()].map((state) => ({
        key: state.key,
        scanned: state.scanned,
        notes: state.graph ? state.graph.notes.length : 0,
        complete: state.complete,
        maxFiles: state.settings.maxFiles,
        revision: state.revision,
        activity: state.activitySeq,
        issues: state.issues.length,
        issuesTruncated: state.issuesTruncated,
      })),
    });
    if (fingerprint === this._lastFingerprint) {
      return;
    }
    this._lastFingerprint = fingerprint;
    this._emitter.fire();
  }

  _log(message) {
    if (this._output) {
      this._output.appendLine(message);
    }
  }
}

module.exports = { ContextModel, decideRefresh, debounceDelay, SETTING_KEYS, FULL_SCAN_KEYS, DEBOUNCE_MAX_WAIT_MS };

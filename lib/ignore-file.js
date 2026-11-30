'use strict';
// `.contextmapignore`: gitignore-style files that keep folders and notes out of the scan.
// A file applies to its own folder and everything below it; patterns are relative to that folder.
// Patterns compile through lib/glob.js (linear-time automaton), so a hostile file cannot freeze the host.

const { compileGlob } = require('./glob');
const { joinPath } = require('./path-utils');

const IGNORE_FILE_NAME = '.contextmapignore';
const MAX_IGNORE_FILE_BYTES = 64 * 1024;
const MAX_IGNORE_PATTERNS = 1000;

const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;
const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);

function errorMessage(error) {
  return error && error.message ? error.message : String(error);
}

function isMissingFileError(error) {
  return Boolean(error) && (error.code === 'ENOENT' || error.code === 'FileNotFound');
}

function trimTrailingBlanks(line) {
  let end = line.length;
  while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t')) {
    end--;
  }
  return line.slice(0, end);
}

// The part of an oversized file that is read: up to the size limit, cut at the last complete line.
function withinSizeLimit(fileBytes) {
  if (fileBytes.length <= MAX_IGNORE_FILE_BYTES) {
    return fileBytes;
  }
  const head = fileBytes.subarray(0, MAX_IGNORE_FILE_BYTES);
  const lastBreak = Math.max(head.lastIndexOf(LINE_FEED), head.lastIndexOf(CARRIAGE_RETURN));
  return head.subarray(0, lastBreak + 1);
}

// Turns one line into { negated, directoriesOnly, glob }, or null for a blank line, a comment or a
// line that has no pattern left. Throws for a pattern the glob compiler rejects.
function parseLine(rawLine) {
  const line = trimTrailingBlanks(rawLine);
  if (line === '' || line.startsWith('#')) {
    return null;
  }
  const negated = line.startsWith('!');
  let pattern = negated ? line.slice(1) : line;
  const directoriesOnly = pattern.endsWith('/');
  if (directoriesOnly) {
    pattern = pattern.slice(0, -1);
  }
  if (pattern === '' || pattern === '/') {
    return null;
  }
  return { negated, directoriesOnly, glob: compileGlob(pattern) };
}

// Returns the rules in file order. `report(message)` gets one line per problem (limits, bad pattern).
function parseIgnoreFile(fileBytes, report = () => {}) {
  if (fileBytes.length > MAX_IGNORE_FILE_BYTES) {
    report(`larger than ${MAX_IGNORE_FILE_BYTES / 1024} KB; only the first ${MAX_IGNORE_FILE_BYTES / 1024} KB are read`);
  }
  let text = new TextDecoder('utf-8').decode(withinSizeLimit(fileBytes));
  if (text.startsWith(BYTE_ORDER_MARK)) {
    text = text.slice(1);
  }

  const rules = [];
  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    let rule;
    try {
      rule = parseLine(rawLine);
    } catch (error) {
      report(`skipped invalid pattern ${JSON.stringify(rawLine)}: ${errorMessage(error)}`);
      continue;
    }
    if (rule === null) {
      continue;
    }
    if (rules.length >= MAX_IGNORE_PATTERNS) {
      report(`more than ${MAX_IGNORE_PATTERNS} patterns; only the first ${MAX_IGNORE_PATTERNS} are used`);
      break;
    }
    rules.push(rule);
  }
  return rules;
}

// Reads and parses the ignore file at `filePath`. Never throws: an unreadable file is reported
// and counts as empty, so the scan continues. `report(message)` gets messages that name the file.
async function readIgnoreRules(fileSource, filePath, report = () => {}) {
  const reportProblem = (problem) => report(`Ignore file "${filePath}": ${problem}`);
  let fileBytes;
  try {
    fileBytes = await fileSource.readBytes(filePath);
  } catch (error) {
    reportProblem(`cannot read, ignored (${errorMessage(error)})`);
    return [];
  }
  return parseIgnoreFile(fileBytes, reportProblem);
}

// layers: [{ base, rules }] from the outermost folder to the innermost; `base` is the folder of the
// ignore file ('' for the workspace folder). The last matching rule wins, and deeper layers come
// later, so a deeper file overrides a shallower one.
function isIgnored(layers, path, isDirectory) {
  let ignored = false;
  for (const { base, rules } of layers) {
    const relativePath = base === '' ? path : path.slice(base.length + 1);
    for (const rule of rules) {
      if ((isDirectory || !rule.directoriesOnly) && rule.glob.test(relativePath)) {
        ignored = !rule.negated;
      }
    }
  }
  return ignored;
}

// Adds the ignore file of `directory` to `layers` when `entries` (its listing) names one.
// A symlinked ignore file is not followed, like a symlinked note.
async function extendLayers(fileSource, directory, entries, layers, report) {
  const hasIgnoreFile = entries.some((entry) => entry.type === 'file' && entry.name === IGNORE_FILE_NAME);
  if (!hasIgnoreFile) {
    return layers;
  }
  const rules = await readIgnoreRules(fileSource, joinPath(directory, IGNORE_FILE_NAME), report);
  return rules.length === 0 ? layers : [...layers, { base: directory, rules }];
}

// For the incremental update of one path: answers "is this path ignored by the ignore files above
// it" the way the full scan would. Folders are checked top-down, and the ignore file of an ignored
// folder is never read. Results are memoised for the lifetime of the lookup.
function createIgnoreLookup(fileSource, report = () => {}) {
  const layersByDirectory = new Map();

  async function layersOf(directory) {
    if (!layersByDirectory.has(directory)) {
      layersByDirectory.set(directory, await loadLayer(directory));
    }
    return layersByDirectory.get(directory);
  }

  async function loadLayer(directory) {
    const parentLayers = directory === '' ? [] : await layersOf(directory.slice(0, Math.max(directory.lastIndexOf('/'), 0)));
    const filePath = joinPath(directory, IGNORE_FILE_NAME);
    let info;
    try {
      info = await fileSource.stat(filePath);
    } catch (error) {
      if (!isMissingFileError(error)) {
        report(`Ignore file "${filePath}": cannot read, ignored (${errorMessage(error)})`);
      }
      return parentLayers;
    }
    if (info.type !== 'file') {
      return parentLayers;
    }
    const rules = await readIgnoreRules(fileSource, filePath, report);
    return rules.length === 0 ? parentLayers : [...parentLayers, { base: directory, rules }];
  }

  return {
    async isPathIgnored(path) {
      const segments = path.split('/');
      let layers = await layersOf('');
      for (let length = 1; length < segments.length; length++) {
        const directory = segments.slice(0, length).join('/');
        if (isIgnored(layers, directory, true)) {
          return true;
        }
        layers = await layersOf(directory);
      }
      return isIgnored(layers, path, false);
    },
  };
}

module.exports = {
  IGNORE_FILE_NAME,
  MAX_IGNORE_FILE_BYTES,
  MAX_IGNORE_PATTERNS,
  parseIgnoreFile,
  readIgnoreRules,
  isIgnored,
  extendLayers,
  createIgnoreLookup,
};

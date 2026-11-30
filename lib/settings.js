'use strict';
// Settings defaults and validation. Input is the plain object of `contextMap.*` values;
// output always has every key. Invalid entries are skipped and reported through `report(message)`.

const { compileGlob } = require('./glob');
const { MAX_GLOBS_PER_SETTING } = require('./limits');

const RULE_NAMES = [
  'deadLink',
  'ambiguousWikilink',
  'fileWarning',
  'missingDescription',
  'orphan',
  'folderWithoutIndex',
  'requiredFields',
];

const DEFAULT_SETTINGS = Object.freeze({
  include: Object.freeze(['**/*.md', '**/*.markdown']),
  exclude: Object.freeze(
    ['node_modules', 'vendor', '.git', 'dist', 'build', 'out', '.venv', 'var', 'cache', '.cache', 'coverage', 'target', '__pycache__', '.next', '.nuxt', '.gradle', '.tox', '.mypy_cache', 'tmp']
  ),
  groupDepth: 1,
  descriptionField: 'description',
  indexFileNames: Object.freeze(['README.md', 'index.md']),
  orphanIgnore: Object.freeze(['CHANGELOG.md']),
  requiredFields: Object.freeze([]),
  rules: Object.freeze({
    deadLink: true,
    ambiguousWikilink: true,
    fileWarning: true,
    missingDescription: false,
    orphan: false,
    folderWithoutIndex: false,
    requiredFields: true,
  }),
  maxFiles: 10000,
  maxFileSizeKb: 512,
  pathLinks: true,
  useIgnoreFiles: true,
});

function stringList(value, fallback, name, report) {
  if (value === undefined) {
    return [...fallback];
  }
  if (!Array.isArray(value)) {
    report(`contextMap.${name} must be a list of strings; using the default`);
    return [...fallback];
  }
  return value.filter((item) => {
    const valid = typeof item === 'string' && item.trim() !== '';
    if (!valid) {
      report(`contextMap.${name}: skipped invalid entry ${JSON.stringify(item)}`);
    }
    return valid;
  });
}

// Keeps the first MAX_GLOBS_PER_SETTING entries of a list from the settings, before anything is
// validated or compiled; reports the cut once.
function firstEntries(entries, name, report) {
  if (entries.length <= MAX_GLOBS_PER_SETTING) {
    return entries;
  }
  report(`contextMap.${name}: more than ${MAX_GLOBS_PER_SETTING} entries; only the first ${MAX_GLOBS_PER_SETTING} are used`);
  return entries.slice(0, MAX_GLOBS_PER_SETTING);
}

function globList(value, fallback, name, report) {
  const capped = Array.isArray(value) ? firstEntries(value, name, report) : value;
  return stringList(capped, fallback, name, report).filter((pattern) => {
    try {
      compileGlob(pattern);
      return true;
    } catch (error) {
      report(`contextMap.${name}: invalid glob ${JSON.stringify(pattern)}: ${error.message}`);
      return false;
    }
  });
}

function positiveInteger(value, fallback, name, report) {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isInteger(value) || value < 1) {
    report(`contextMap.${name} must be an integer >= 1; using ${fallback}`);
    return fallback;
  }
  return value;
}

function booleanValue(value, fallback, name, report) {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'boolean') {
    report(`contextMap.${name} must be true or false; using ${fallback}`);
    return fallback;
  }
  return value;
}

function ruleToggles(value, report) {
  const rules = { ...DEFAULT_SETTINGS.rules };
  if (value === undefined) {
    return rules;
  }
  if (typeof value !== 'object' || value === null) {
    report('contextMap.rules must be an object; using the defaults');
    return rules;
  }
  for (const rule of RULE_NAMES) {
    rules[rule] = booleanValue(value[rule], rules[rule], `rules.${rule}`, report);
  }
  return rules;
}

function requiredFieldEntries(value, report) {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    report('contextMap.requiredFields must be a list; ignoring it');
    return [];
  }
  const entries = [];
  for (const entry of firstEntries(value, 'requiredFields', report)) {
    const fields = entry && Array.isArray(entry.fields) ? entry.fields : null;
    const validFields = fields !== null && fields.length > 0 && fields.every((f) => typeof f === 'string' && f !== '');
    if (!entry || typeof entry.glob !== 'string' || !validFields) {
      report(`contextMap.requiredFields: skipped malformed entry ${JSON.stringify(entry)}`);
      continue;
    }
    try {
      compileGlob(entry.glob);
    } catch (error) {
      report(`contextMap.requiredFields: invalid glob ${JSON.stringify(entry.glob)}: ${error.message}`);
      continue;
    }
    entries.push({ glob: entry.glob, fields: [...entry.fields] });
  }
  return entries;
}

function descriptionFieldName(value, report) {
  if (value === undefined) {
    return DEFAULT_SETTINGS.descriptionField;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    report('contextMap.descriptionField must be a non-empty string; using the default');
    return DEFAULT_SETTINGS.descriptionField;
  }
  return value;
}

function normalizeSettings(raw = {}, report = () => {}) {
  const input = raw === null || typeof raw !== 'object' ? {} : raw;
  const defaults = DEFAULT_SETTINGS;
  return {
    include: globList(input.include, defaults.include, 'include', report),
    exclude: globList(input.exclude, defaults.exclude, 'exclude', report),
    groupDepth: positiveInteger(input.groupDepth, defaults.groupDepth, 'groupDepth', report),
    descriptionField: descriptionFieldName(input.descriptionField, report),
    indexFileNames: stringList(input.indexFileNames, defaults.indexFileNames, 'indexFileNames', report),
    orphanIgnore: globList(input.orphanIgnore, defaults.orphanIgnore, 'orphanIgnore', report),
    requiredFields: requiredFieldEntries(input.requiredFields, report),
    rules: ruleToggles(input.rules, report),
    maxFiles: positiveInteger(input.maxFiles, defaults.maxFiles, 'maxFiles', report),
    maxFileSizeKb: positiveInteger(input.maxFileSizeKb, defaults.maxFileSizeKb, 'maxFileSizeKb', report),
    pathLinks: booleanValue(input.pathLinks, defaults.pathLinks, 'pathLinks', report),
    useIgnoreFiles: booleanValue(input.useIgnoreFiles, defaults.useIgnoreFiles, 'useIgnoreFiles', report),
  };
}

module.exports = { DEFAULT_SETTINGS, RULE_NAMES, normalizeSettings };

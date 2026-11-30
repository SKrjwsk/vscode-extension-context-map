'use strict';
// Turns a graph plus settings into issues. Each rule is toggled separately (settings.rules.<rule>).
// While the graph is incomplete, rules that depend on notes not scanned are suspended.
// Settings (including `pathLinks`, which decides in graph.js whether backtick paths become edges)
// are validated by settings.js; this module re-exports its defaults for convenience.

const { compileGlob, compileGlobs, matchesAnyGlob } = require('./glob');
const { hasFieldValue } = require('./parse');
const { normalizeSettings, DEFAULT_SETTINGS, RULE_NAMES } = require('./settings');
const { MAX_ISSUES_PER_FOLDER, MAX_NAMED_CANDIDATES, MAX_NAMED_FIELDS, MAX_MESSAGE_TARGET_LENGTH } = require('./limits');
const { createTimeSlice } = require('./time-slice');

const SEVERITY = {
  deadLink: 'error',
  ambiguousWikilink: 'warning',
  fileWarning: 'information',
  missingDescription: 'warning',
  orphan: 'information',
  folderWithoutIndex: 'information',
  requiredFields: 'warning',
};

const SUSPENDED_WHEN_INCOMPLETE = new Set(['deadLink', 'ambiguousWikilink', 'orphan', 'folderWithoutIndex']);

function issue(rule, path, line, message) {
  return { rule, path, line, message, severity: SEVERITY[rule] };
}

function quotedTarget(target) {
  return target.length > MAX_MESSAGE_TARGET_LENGTH ? `${target.slice(0, MAX_MESSAGE_TARGET_LENGTH)}…` : target;
}

function deadLinkMessage(dead) {
  const kind = dead.type === 'wikilink' ? 'Wikilink' : 'Link';
  const base = `${kind} target not found: ${quotedTarget(dead.target)}`;
  if (!dead.caseMismatch) {
    return base;
  }
  return `${base} (a note exists at "${dead.caseMismatch}" that differs only in case or Unicode normalisation; the link breaks on case-sensitive systems and on GitHub)`;
}

// "a, b, c and 4 more": the first `maxNamed` items, the rest counted.
function shortList(items, maxNamed) {
  const named = items.slice(0, maxNamed).join(', ');
  const others = items.length - maxNamed;
  return others > 0 ? `${named} and ${others} more` : named;
}

function ambiguousMessage(entry) {
  const { candidates } = entry;
  return `Wikilink [[${quotedTarget(entry.target)}]] matches ${candidates.length} notes: ${shortList(candidates, MAX_NAMED_CANDIDATES)}`;
}

// Collects issues up to MAX_ISSUES_PER_FOLDER. `add` returns false once the list is full, so a check
// stops early instead of building issues that are thrown away. `pause` comes from lib/time-slice.js.
function createIssueList(pause) {
  const issues = [];
  return {
    issues,
    truncated: false,
    pause,
    add(found) {
      if (issues.length >= MAX_ISSUES_PER_FOLDER) {
        this.truncated = true;
        return false;
      }
      issues.push(found);
      return true;
    },
  };
}

// Each check adds its issues to `list` and stops when `list.add` returns false.
const CHECKS = {
  deadLink: (graph, settings, list) => {
    for (const dead of graph.dead) {
      if (!list.add(issue('deadLink', dead.from, dead.line, deadLinkMessage(dead)))) {
        return;
      }
    }
  },

  ambiguousWikilink: (graph, settings, list) => {
    for (const entry of graph.ambiguous) {
      if (!list.add(issue('ambiguousWikilink', entry.from, entry.line, ambiguousMessage(entry)))) {
        return;
      }
    }
  },

  fileWarning: (graph, settings, list) => {
    for (const note of graph.notes) {
      for (const warning of note.warnings) {
        if (!list.add(issue('fileWarning', note.path, 1, warning))) {
          return;
        }
      }
    }
  },

  missingDescription: (graph, settings, list) => {
    for (const note of graph.notes) {
      const missing = !hasFieldValue(note.fields, settings.descriptionField);
      if (missing && !list.add(issue('missingDescription', note.path, 1, `Missing field "${settings.descriptionField}"`))) {
        return;
      }
    }
  },

  orphan: async (graph, settings, list) => {
    const ignoredGlobs = compileGlobs(settings.orphanIgnore);
    for (const note of graph.notes) {
      const isCandidate = !note.isIndex && graph.inDegree.get(note.path) === 0;
      if (!isCandidate || (await matchesAnyGlob(ignoredGlobs, note.path, list.pause))) {
        continue;
      }
      if (!list.add(issue('orphan', note.path, 1, 'No other note links to this note'))) {
        return;
      }
    }
  },

  folderWithoutIndex: (graph, settings, list) => {
    const hasIndexByFolder = new Map();
    for (const note of graph.notes) {
      hasIndexByFolder.set(note.folder, hasIndexByFolder.get(note.folder) || note.isIndex);
    }
    for (const [folder, hasIndex] of hasIndexByFolder) {
      if (!hasIndex && !list.add(issue('folderWithoutIndex', folder, 1, 'Folder has no index note'))) {
        return;
      }
    }
  },

  requiredFields: async (graph, settings, list) => {
    for (const entry of settings.requiredFields) {
      const glob = compileGlob(entry.glob);
      for (const note of graph.notes) {
        const missing = entry.fields.filter((name) => !hasFieldValue(note.fields, name));
        if (missing.length === 0) {
          continue;
        }
        const matches = glob.test(note.path);
        const pending = list.pause();
        if (pending) {
          await pending;
        }
        if (matches && !list.add(issue('requiredFields', note.path, 1, `Missing required fields: ${shortList(missing, MAX_NAMED_FIELDS)}`))) {
          return;
        }
      }
    }
  },
};

function isRuleActive(rule, graph, settings) {
  return settings.rules[rule] && (graph.complete || !SUSPENDED_WHEN_INCOMPLETE.has(rule));
}

// Returns { issues, truncated }: Issue[] = { rule, path, line, message, severity }, grouped by rule in a
// fixed order, at most MAX_ISSUES_PER_FOLDER; `truncated` is true when more were found. Yields to the
// event loop while matching globs (`pause` from lib/time-slice.js; the default yields with setImmediate).
async function computeIssues(graph, rawSettings, pause = createTimeSlice().pause) {
  const settings = normalizeSettings(rawSettings);
  const list = createIssueList(pause);
  for (const rule of RULE_NAMES) {
    if (isRuleActive(rule, graph, settings)) {
      await CHECKS[rule](graph, settings, list);
    }
    if (list.truncated) {
      break;
    }
  }
  return { issues: list.issues, truncated: list.truncated };
}

module.exports = { computeIssues, isRuleActive, SEVERITY, DEFAULT_SETTINGS, RULE_NAMES, normalizeSettings };

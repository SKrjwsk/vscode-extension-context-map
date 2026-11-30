'use strict';
// Plain-text view of the Issues tree for pasting into a ticket or a todo. Pure logic, no `vscode`.
//
// Format, one line per issue, grouped by rule, then note path (all sorted):
//   # <folder> — <n> notes, <n> issues
//   > <partial-scan or truncated banner, when present>
//
//   ## <Rule label> (<count>)
//   - <path>:<line> — <message>

const { RULE_NAMES } = require('./settings');
const { MAX_ISSUES_PER_FOLDER } = require('./limits');

const RULE_LABELS = {
  deadLink: 'Dead links',
  ambiguousWikilink: 'Ambiguous wikilinks',
  fileWarning: 'File warnings',
  missingDescription: 'Missing descriptions',
  orphan: 'Orphan notes',
  folderWithoutIndex: 'Folders without index note',
  requiredFields: 'Missing required fields',
};

const TRUNCATED_ISSUES_TEXT = `Issue list truncated at ${MAX_ISSUES_PER_FOLDER}`;

function partialScanText(maxFiles) {
  return `Limit of ${maxFiles} notes reached; raise contextMap.maxFiles or narrow contextMap.include/exclude`;
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function compareText(a, b) {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

// Groups the issues of one folder by rule, then by note path; issues of a note are ordered by line, then message.
function groupByRule(issues) {
  const byRule = new Map();
  for (const issue of issues) {
    if (!byRule.has(issue.rule)) {
      byRule.set(issue.rule, new Map());
    }
    const byPath = byRule.get(issue.rule);
    if (!byPath.has(issue.path)) {
      byPath.set(issue.path, []);
    }
    byPath.get(issue.path).push(issue);
  }
  return RULE_NAMES.filter((rule) => byRule.has(rule)).map((rule) => {
    const byPath = byRule.get(rule);
    const notes = [...byPath.keys()].sort(compareText).map((path) => ({
      path,
      issues: byPath.get(path).sort((a, b) => a.line - b.line || compareText(a.message, b.message)),
    }));
    return { rule, count: notes.reduce((sum, note) => sum + note.issues.length, 0), notes };
  });
}

// The text opens as a Markdown document, so a note named "[a](command:…).md" must not become a clickable link:
// every character that builds links, HTML or emphasis is backslash-escaped.
function escapeMarkdown(text) {
  return String(text).replace(/[\\[\]()<>`*_]/g, '\\$&');
}

function oneLine(text) {
  return escapeMarkdown(String(text).replace(/\s+/g, ' ').trim());
}

// A folder without an index note has no position: its path is the folder itself ('' = the workspace folder).
function issueLine(rule, note, issue) {
  if (rule === 'folderWithoutIndex') {
    return `- ${note.path === '' ? '.' : oneLine(note.path)} — ${oneLine(issue.message)}`;
  }
  return `- ${oneLine(note.path)}:${issue.line} — ${oneLine(issue.message)}`;
}

function groupLines(group) {
  const lines = [`## ${RULE_LABELS[group.rule]} (${group.count})`];
  for (const note of group.notes) {
    for (const issue of note.issues) {
      lines.push(issueLine(group.rule, note, issue));
    }
  }
  return lines;
}

// Groups of one folder that are enabled (when `folder.rules` is given) and match `onlyRule` (when given).
function selectedGroups(folder, onlyRule) {
  const groups = folder.groups || groupByRule(folder.issues);
  return groups.filter((group) => (!onlyRule || group.rule === onlyRule) && (!folder.rules || folder.rules[group.rule] !== false));
}

function folderLines(folder, onlyRule) {
  const groups = selectedGroups(folder, onlyRule);
  const issueCount = groups.reduce((sum, group) => sum + group.count, 0);
  const lines = [`# ${oneLine(folder.name)} — ${plural(folder.noteCount, 'note')}, ${plural(issueCount, 'issue')}`];
  if (!folder.complete) {
    lines.push(`> ${partialScanText(folder.maxFiles)}`);
  }
  if (folder.issuesTruncated) {
    lines.push(`> ${TRUNCATED_ISSUES_TEXT}`);
  }
  if (groups.length === 0) {
    lines.push('', 'No issues.');
  }
  for (const group of groups) {
    lines.push('', ...groupLines(group));
  }
  return { lines, issueCount };
}

// Folders without a finished scan are left out. Several folders: one `# <folder>` block each, separated by a blank line.
// Returns { text, issueCount }; the text has no trailing newline.
function buildIssuesText(folders, { onlyRule } = {}) {
  const lines = [];
  let issueCount = 0;
  for (const folder of folders) {
    if (!folder.scanned) {
      continue;
    }
    if (lines.length > 0) {
      lines.push('');
    }
    const block = folderLines(folder, onlyRule);
    for (const line of block.lines) {
      lines.push(line);
    }
    issueCount += block.issueCount;
  }
  return { text: lines.join('\n'), issueCount };
}

module.exports = { RULE_LABELS, TRUNCATED_ISSUES_TEXT, partialScanText, plural, groupByRule, buildIssuesText };

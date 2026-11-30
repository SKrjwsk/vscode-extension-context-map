'use strict';
// Every limit that protects the extension host from a hostile or huge folder, in one place
// (SPEC "Limits"). Settings and ignore files are controlled by the workspace, also an untrusted one.

// Above this many visible notes the graph view draws only the group nodes and asks for a group filter.
// The host sends the value in the graph payload, so the webview never keeps its own copy.
const MAX_DRAWN_NOTES = 10000;

// Longest synchronous stretch of a scan, parse or rule loop before it yields to the event loop.
const MAX_SYNC_MS = 20;

// Glob patterns (settings and ignore files): longer or wilder patterns are skipped and reported.
const MAX_GLOB_LENGTH = 256;
const MAX_GLOB_WILDCARDS = 32;
// Entries used from one glob list setting (include, exclude, orphanIgnore) and from requiredFields.
const MAX_GLOBS_PER_SETTING = 100;
// Field names used from one requiredFields entry, and the longest name used; others are skipped and reported.
const MAX_REQUIRED_FIELDS = 32;
const MAX_FIELD_NAME_LENGTH = 64;

// `.contextmapignore`: a larger file is not read at all; only the first patterns of a file are used.
const MAX_IGNORE_FILE_BYTES = 64 * 1024;
const MAX_IGNORE_PATTERNS = 1000;

// Links extracted from one note; the rest of the note is not searched for links.
const MAX_LINKS_PER_NOTE = 1000;
// Issues kept per workspace folder; the Issues tree says when the list was cut.
const MAX_ISSUES_PER_FOLDER = 5000;
// Note rows that "Expand All" opens in the Issues tree (rule groups are always opened); the rest stay collapsed.
const MAX_EXPANDED_NOTES = 500;
// Candidates named in an ambiguous-wikilink message; the others are counted.
const MAX_NAMED_CANDIDATES = 5;
// Missing fields named in a requiredFields message; the others are counted.
const MAX_NAMED_FIELDS = 5;
// Characters of a link target quoted in a message; a longer target is cut and ends with an ellipsis.
const MAX_MESSAGE_TARGET_LENGTH = 200;

module.exports = {
  MAX_MESSAGE_TARGET_LENGTH,
  MAX_DRAWN_NOTES,
  MAX_SYNC_MS,
  MAX_GLOB_LENGTH,
  MAX_GLOB_WILDCARDS,
  MAX_GLOBS_PER_SETTING,
  MAX_REQUIRED_FIELDS,
  MAX_FIELD_NAME_LENGTH,
  MAX_IGNORE_FILE_BYTES,
  MAX_IGNORE_PATTERNS,
  MAX_LINKS_PER_NOTE,
  MAX_ISSUES_PER_FOLDER,
  MAX_EXPANDED_NOTES,
  MAX_NAMED_CANDIDATES,
  MAX_NAMED_FIELDS,
};

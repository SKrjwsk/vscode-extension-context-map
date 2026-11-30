'use strict';
// Glob matching for include, exclude and rule settings.
// Syntax: `*`, `**`, `?`, `{a,b}`. Case-insensitive (NFC + lower case).
// A pattern without '/' matches a file or folder name at any depth; a leading '/' anchors it to the root.
//
// Patterns come from workspace settings, which an untrusted folder controls. A pattern is compiled
// to a small automaton and matched by tracking the set of reachable states, so matching takes
// time proportional to path length x pattern length. A backtracking RegExp would let a pattern
// such as `*a*a*a*a*a*a*a*a*a*a*b` freeze the extension host on a long file name.

const { toKey, baseName } = require('./path-utils');

const ANY_CHARACTER = () => true;
const NOT_SLASH = (char) => char !== '/';
const equalTo = (expected) => (char) => char === expected;

// ---------- automaton ----------
// Each state has `moves` (consume one character accepted by `accepts`, go to `to`) and
// `skips` (go to another state without consuming anything).

function addState(automaton) {
  automaton.push({ moves: [], skips: [] });
  return automaton.length - 1;
}

function addMove(automaton, from, accepts, to) {
  automaton[from].moves.push({ accepts, to });
}

function addSkip(automaton, from, to) {
  automaton[from].skips.push(to);
}

// One character accepted by `accepts`.
function addStep(automaton, from, accepts) {
  const to = addState(automaton);
  addMove(automaton, from, accepts, to);
  return to;
}

// Any number of characters accepted by `accepts` (`*` or `**`).
function addRepeat(automaton, from, accepts) {
  const loop = addState(automaton);
  addSkip(automaton, from, loop);
  addMove(automaton, loop, accepts, loop);
  return loop;
}

// `**/`: nothing, or any characters ending with '/' (zero or more folders).
function addOptionalFolders(automaton, from) {
  const inside = addState(automaton);
  const end = addState(automaton);
  addSkip(automaton, from, end);
  addSkip(automaton, from, inside);
  addMove(automaton, inside, ANY_CHARACTER, inside);
  addMove(automaton, inside, equalTo('/'), end);
  return end;
}

// Trailing `/**`: nothing, or '/' and anything below, so "dir/**" also matches "dir" itself
// and a folder is excluded before it is entered.
function addOptionalContent(automaton, from) {
  const inside = addState(automaton);
  const end = addState(automaton);
  addMove(automaton, from, equalTo('/'), inside);
  addMove(automaton, inside, ANY_CHARACTER, inside);
  addSkip(automaton, inside, end);
  addSkip(automaton, from, end);
  return end;
}

function addAlternatives(automaton, from, alternatives) {
  const join = addState(automaton);
  for (const alternative of alternatives) {
    const start = addState(automaton);
    addSkip(automaton, from, start);
    addSkip(automaton, compileSequence(automaton, start, alternative), join);
  }
  return join;
}

// ---------- pattern syntax ----------

// Index of the '}' closing the '{' at `openIndex`, honouring nesting and escapes.
function findClosingBrace(pattern, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < pattern.length; i++) {
    if (pattern[i] === '\\') {
      i++;
    } else if (pattern[i] === '{') {
      depth++;
    } else if (pattern[i] === '}') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  throw new Error('Unclosed "{"');
}

function splitAlternatives(body) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\\') {
      i++;
    } else if (body[i] === '{') {
      depth++;
    } else if (body[i] === '}') {
      depth--;
    } else if (body[i] === ',' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

function addStars(automaton, from, pattern, index) {
  let end = index;
  while (pattern[end] === '*') {
    end++;
  }
  if (end - index < 2) {
    return { state: addRepeat(automaton, from, NOT_SLASH), next: end };
  }
  const startsSegment = index === 0 || pattern[index - 1] === '/';
  if (startsSegment && pattern[end] === '/') {
    return { state: addOptionalFolders(automaton, from), next: end + 1 };
  }
  return { state: addRepeat(automaton, from, ANY_CHARACTER), next: end };
}

// Adds the states for `pattern` after state `from`; returns the state reached at its end.
function compileSequence(automaton, from, pattern) {
  let state = from;
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i];
    if (char === '/' && pattern.startsWith('/**', i) && i + 3 === pattern.length) {
      return addOptionalContent(automaton, state);
    }
    if (char === '*') {
      const stars = addStars(automaton, state, pattern, i);
      state = stars.state;
      i = stars.next;
    } else if (char === '?') {
      state = addStep(automaton, state, NOT_SLASH);
      i++;
    } else if (char === '{') {
      const close = findClosingBrace(pattern, i);
      state = addAlternatives(automaton, state, splitAlternatives(pattern.slice(i + 1, close)));
      i = close + 1;
    } else if (char === '}') {
      throw new Error('Unmatched "}"');
    } else if (char === '\\') {
      if (i + 1 >= pattern.length) {
        throw new Error('Trailing backslash');
      }
      state = addStep(automaton, state, equalTo(pattern[i + 1]));
      i += 2;
    } else {
      state = addStep(automaton, state, equalTo(char));
      i++;
    }
  }
  return state;
}

// ---------- matching ----------

function withSkips(automaton, states) {
  const reached = new Set(states);
  const pending = [...reached];
  while (pending.length > 0) {
    for (const next of automaton[pending.pop()].skips) {
      if (!reached.has(next)) {
        reached.add(next);
        pending.push(next);
      }
    }
  }
  return reached;
}

function matchesWhole(automaton, accepting, text) {
  let current = withSkips(automaton, [0]);
  for (let i = 0; i < text.length; i++) {
    const next = [];
    for (const state of current) {
      for (const move of automaton[state].moves) {
        if (move.accepts(text[i])) {
          next.push(move.to);
        }
      }
    }
    if (next.length === 0) {
      return false;
    }
    current = withSkips(automaton, next);
  }
  return current.has(accepting);
}

// Throws an Error with a readable message for an invalid pattern.
function compileGlob(pattern) {
  if (typeof pattern !== 'string' || pattern.trim() === '') {
    throw new Error('Empty glob pattern');
  }
  const anchored = pattern.startsWith('/');
  const key = toKey(anchored ? pattern.slice(1) : pattern);
  const matchesFullPath = anchored || key.includes('/');
  const automaton = [];
  const accepting = compileSequence(automaton, addState(automaton), key);
  return {
    pattern,
    test(path) {
      const pathKey = toKey(path);
      return matchesWhole(automaton, accepting, matchesFullPath ? pathKey : baseName(pathKey));
    },
  };
}

// Returns `(path) => boolean`, true when any valid pattern matches. Invalid patterns are
// skipped and reported once through `report(message)`.
function createMatcher(patterns, report = () => {}) {
  const compiled = [];
  for (const pattern of patterns) {
    try {
      compiled.push(compileGlob(pattern));
    } catch (error) {
      report(`Invalid glob ${JSON.stringify(pattern)}: ${error.message}`);
    }
  }
  return (path) => compiled.some((glob) => glob.test(path));
}

module.exports = { compileGlob, createMatcher };

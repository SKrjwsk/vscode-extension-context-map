'use strict';
// Glob matching for include, exclude and rule settings.
// Syntax: `*`, `**`, `?`, `{a,b}`. Case-insensitive (NFC + lower case).
// A pattern without '/' matches a file or folder name at any depth; a leading '/' anchors it to the root.
//
// Patterns come from workspace settings and ignore files, which an untrusted folder controls. A pattern
// is compiled to a small automaton and matched by tracking the set of reachable states, so matching
// takes time proportional to path length x pattern size. A backtracking RegExp would let a pattern
// such as `*a*a*a*a*a*a*a*a*a*a*b` freeze the extension host on a long file name. Pattern size is
// capped (lib/limits.js), so one test stays short; loops over many patterns yield (lib/time-slice.js).

const { toKey, baseName } = require('./path-utils');
const { MAX_GLOB_LENGTH, MAX_GLOB_WILDCARDS } = require('./limits');

// What one move of the automaton consumes: any character, any character except '/', or one character.
const ANY_CHARACTER = { only: null, exceptSlash: false };
const NOT_SLASH = { only: null, exceptSlash: true };
const equalTo = (expected) => ({ only: expected, exceptSlash: false });

function accepts(move, char) {
  if (move.only !== null) {
    return char === move.only;
  }
  return !move.exceptSlash || char !== '/';
}

// ---------- automaton ----------
// Each state has `moves` (consume one character accepted by `accepts`, go to `to`) and
// `skips` (go to another state without consuming anything).

function addState(automaton) {
  automaton.push({ moves: [], skips: [] });
  return automaton.length - 1;
}

function addMove(automaton, from, consumes, to) {
  automaton[from].moves.push({ only: consumes.only, exceptSlash: consumes.exceptSlash, to });
}

function addSkip(automaton, from, to) {
  automaton[from].skips.push(to);
}

// One character described by `consumes`.
function addStep(automaton, from, consumes) {
  const to = addState(automaton);
  addMove(automaton, from, consumes, to);
  return to;
}

// Any number of characters described by `consumes` (`*` or `**`).
function addRepeat(automaton, from, consumes) {
  const loop = addState(automaton);
  addSkip(automaton, from, loop);
  addMove(automaton, loop, consumes, loop);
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

// `*`, `?`, `{` and every `,` inside braces: each one adds states that can be active at the same time.
function countWildcards(pattern) {
  let count = 0;
  let braceDepth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\') {
      i++;
    } else if (char === '*' || char === '?') {
      count++;
    } else if (char === '{') {
      braceDepth++;
      count++;
    } else if (char === '}') {
      braceDepth--;
    } else if (char === ',' && braceDepth > 0) {
      count++;
    }
  }
  return count;
}

function checkSize(pattern) {
  if (pattern.length > MAX_GLOB_LENGTH) {
    throw new Error(`Longer than ${MAX_GLOB_LENGTH} characters`);
  }
  if (countWildcards(pattern) > MAX_GLOB_WILDCARDS) {
    throw new Error(`More than ${MAX_GLOB_WILDCARDS} wildcards (*, ?, {, ,)`);
  }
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

function withSkips(automaton, state) {
  const reached = new Set([state]);
  const pending = [state];
  while (pending.length > 0) {
    for (const next of automaton[pending.pop()].skips) {
      if (!reached.has(next)) {
        reached.add(next);
        pending.push(next);
      }
    }
  }
  return [...reached];
}

// The automaton in the form the matcher walks: per state its moves and the states reachable from it
// through skips (itself included), plus reusable buffers, so a test allocates nothing.
function toMachine(automaton, accepting) {
  const stateCount = automaton.length;
  return {
    moves: automaton.map((state) => state.moves),
    closures: automaton.map((state, index) => withSkips(automaton, index)),
    accepting,
    seenInStep: new Float64Array(stateCount),
    step: 0,
    current: new Int32Array(stateCount),
    next: new Int32Array(stateCount),
  };
}

function matchesWhole(machine, text) {
  const { moves, closures } = machine;
  let current = machine.current;
  let next = machine.next;
  let currentCount = 0;
  for (const state of closures[0]) {
    current[currentCount++] = state;
  }

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const step = ++machine.step;
    let nextCount = 0;
    for (let c = 0; c < currentCount; c++) {
      for (const move of moves[current[c]]) {
        if (!accepts(move, char)) {
          continue;
        }
        for (const reached of closures[move.to]) {
          if (machine.seenInStep[reached] !== step) {
            machine.seenInStep[reached] = step;
            next[nextCount++] = reached;
          }
        }
      }
    }
    if (nextCount === 0) {
      return false;
    }
    [current, next] = [next, current];
    currentCount = nextCount;
  }

  for (let c = 0; c < currentCount; c++) {
    if (current[c] === machine.accepting) {
      return true;
    }
  }
  return false;
}

// Throws an Error with a readable message for an invalid pattern.
function compileGlob(pattern) {
  if (typeof pattern !== 'string' || pattern.trim() === '') {
    throw new Error('Empty glob pattern');
  }
  checkSize(pattern);
  const anchored = pattern.startsWith('/');
  const key = toKey(anchored ? pattern.slice(1) : pattern);
  const matchesFullPath = anchored || key.includes('/');
  const automaton = [];
  const accepting = compileSequence(automaton, addState(automaton), key);
  const machine = toMachine(automaton, accepting);
  return {
    pattern,
    test(path) {
      const pathKey = toKey(path);
      return matchesWhole(machine, matchesFullPath ? pathKey : baseName(pathKey));
    },
  };
}

// Compiles every valid pattern. Invalid and oversized patterns are skipped and reported once
// through `report(message)`.
function compileGlobs(patterns, report = () => {}) {
  const compiled = [];
  for (const pattern of patterns) {
    try {
      compiled.push(compileGlob(pattern));
    } catch (error) {
      report(`Invalid glob ${JSON.stringify(pattern)}: ${error.message}`);
    }
  }
  return compiled;
}

// Returns `(path) => boolean`, true when any valid pattern matches. For a single path; loops over
// many paths use matchesAnyGlob, which yields.
function createMatcher(patterns, report = () => {}) {
  const compiled = compileGlobs(patterns, report);
  return (path) => compiled.some((glob) => glob.test(path));
}

// True when any of `globs` matches `path`. Calls `pause()` (lib/time-slice.js) after each pattern
// and awaits it when it returns a promise, so a long list of slow patterns cannot block the host.
async function matchesAnyGlob(globs, path, pause) {
  for (const glob of globs) {
    if (glob.test(path)) {
      return true;
    }
    const pending = pause();
    if (pending) {
      await pending;
    }
  }
  return false;
}

module.exports = { compileGlob, compileGlobs, createMatcher, matchesAnyGlob };

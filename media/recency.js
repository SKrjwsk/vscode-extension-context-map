'use strict';
// How recently notes changed: windows, membership, counts and the brightness ramp.
// Pure, no DOM. Loaded in the webview before graph.js (global `ContextMapRecency`) and by the tests (require).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.ContextMapRecency = api;
  }
})(typeof window !== 'undefined' ? window : this, function () {
  const SECOND = 1000;
  const MINUTE = 60 * SECOND;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  const WEEK = 7 * DAY;

  // Shortest first, so counts are cumulative: a note changed 20 seconds ago is in every window.
  const WINDOWS = [
    { id: '30s', label: '30 seconds', ms: 30 * SECOND },
    { id: '2m', label: '2 minutes', ms: 2 * MINUTE },
    { id: '10m', label: '10 minutes', ms: 10 * MINUTE },
    { id: '1d', label: '1 day', ms: DAY },
    { id: '1w', label: '1 week', ms: WEEK },
  ];
  // A window shorter than this is re-evaluated every second; longer ones change slowly.
  const FAST_TICK_BELOW_MS = 10 * MINUTE;
  const FAST_TICK_MS = SECOND;
  const SLOW_TICK_MS = 30 * SECOND;
  // Brightness of a note at the far edge of the window; a note that just changed is 1.
  const OLDEST_STRENGTH = 0.7;
  // Strength codes for notes that are not drawn as recent.
  const OUTSIDE = -1;
  const UNKNOWN = -2;

  function windowById(id) {
    return WINDOWS.find((candidate) => candidate.id === id) || null;
  }

  // A modification time is epoch milliseconds; null, 0 and anything that is not a finite number mean "unknown age".
  function isKnown(modified) {
    return typeof modified === 'number' && Number.isFinite(modified) && modified > 0;
  }

  // A time in the future (clock difference between the file system and this machine) counts as "just now".
  function ageMs(modified, now) {
    return Math.max(0, now - modified);
  }

  function isWithin(modified, now, windowMs) {
    return isKnown(modified) && ageMs(modified, now) <= windowMs;
  }

  // OUTSIDE or UNKNOWN, or the brightness factor from 1 (just changed) to OLDEST_STRENGTH (edge of the window).
  function strengthOf(modified, now, windowMs) {
    if (!isKnown(modified)) {
      return UNKNOWN;
    }
    const age = ageMs(modified, now);
    return age > windowMs ? OUTSIDE : 1 - (1 - OLDEST_STRENGTH) * (age / windowMs);
  }

  // Cumulative number of notes changed within each window, in WINDOWS order.
  function countByWindow(modifiedTimes, now) {
    return WINDOWS.map((candidate) => ({
      id: candidate.id,
      count: modifiedTimes.filter((modified) => isWithin(modified, now, candidate.ms)).length,
    }));
  }

  function countUnknown(modifiedTimes) {
    return modifiedTimes.filter((modified) => !isKnown(modified)).length;
  }

  // null when no window is chosen: nothing to re-evaluate.
  function tickIntervalMs(windowMs) {
    if (windowMs === null || windowMs === undefined) {
      return null;
    }
    return windowMs < FAST_TICK_BELOW_MS ? FAST_TICK_MS : SLOW_TICK_MS;
  }

  function formatAge(milliseconds) {
    const seconds = Math.floor(milliseconds / SECOND);
    if (seconds < 5) {
      return 'just now';
    }
    if (milliseconds < MINUTE) {
      return `${seconds} s ago`;
    }
    if (milliseconds < HOUR) {
      return `${Math.floor(milliseconds / MINUTE)} min ago`;
    }
    if (milliseconds < DAY) {
      return `${Math.floor(milliseconds / HOUR)} h ago`;
    }
    if (milliseconds < 2 * WEEK) {
      return `${Math.floor(milliseconds / DAY)} d ago`;
    }
    if (milliseconds < 365 * DAY) {
      return `${Math.floor(milliseconds / WEEK)} w ago`;
    }
    return `${Math.floor(milliseconds / (365 * DAY))} y ago`;
  }

  return {
    WINDOWS,
    OUTSIDE,
    UNKNOWN,
    OLDEST_STRENGTH,
    windowById,
    isKnown,
    isWithin,
    strengthOf,
    countByWindow,
    countUnknown,
    tickIntervalMs,
    formatAge,
    ageMs,
  };
});

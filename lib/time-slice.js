'use strict';
// Cooperative time slicing for long loops in the extension host. A loop calls `pause()` after each
// unit of work: null while the current slice is shorter than the budget, otherwise a promise to await,
// which gives the event loop a turn. Counting units is not enough when one unit can be slow
// (a hostile glob, a huge note), so the budget is measured in time.

const { performance } = require('perf_hooks');
const { MAX_SYNC_MS } = require('./limits');

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

// options: { yieldFn, budgetMs } (both optional). Returns { pause, yieldNow }: `yieldNow()` always
// yields and starts a new slice (for loops that also yield every N units).
function createTimeSlice({ yieldFn = yieldToEventLoop, budgetMs = MAX_SYNC_MS } = {}) {
  let sliceStartedAt = performance.now();

  function yieldNow() {
    return Promise.resolve(yieldFn()).then(() => {
      sliceStartedAt = performance.now();
    });
  }

  function pause() {
    return performance.now() - sliceStartedAt < budgetMs ? null : yieldNow();
  }

  return { pause, yieldNow };
}

module.exports = { createTimeSlice, yieldToEventLoop };

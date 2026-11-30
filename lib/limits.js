'use strict';
// Limits shared by the host and the graph webview. The host sends the value in the graph payload, so
// the webview never keeps its own copy.

// Above this many visible notes the graph view draws only the group nodes and asks for a group filter.
const MAX_DRAWN_NOTES = 10000;

module.exports = { MAX_DRAWN_NOTES };

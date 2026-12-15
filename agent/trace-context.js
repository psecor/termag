'use strict';

// The orchestrator sends only a sampled W3C v00 traceparent, with no vendor state.
function traceparentOf(value) {
  return typeof value === 'string' && value.length === 55 && /^00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-[0-9a-f][13579bdf]$/.test(value)
    ? value : undefined;
}

module.exports = { traceparentOf };

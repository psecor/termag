'use strict';

const MAX_EVENT = 8 * 1024 * 1024;

// SSE frames may cross arbitrary network and UTF-8 boundaries.
async function* sseData(body, provider) {
  const decoder = new TextDecoder();
  let buffer = '';
  let data = [];
  let size = 0;
  function addData(line) {
    if (!line.startsWith('data:')) return;
    size += line.length;
    if (size > MAX_EVENT) throw new Error(`${provider} stream event is too large`);
    data.push(line.slice(5).replace(/^ /, ''));
  }
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let at;
    while ((at = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, at).replace(/\r$/, '');
      buffer = buffer.slice(at + 1);
      if (!line) {
        if (data.length) yield data.join('\n');
        data = [];
        size = 0;
      } else addData(line);
    }
    if (buffer.length > MAX_EVENT) throw new Error(`${provider} stream line is too large`);
  }
  addData((buffer + decoder.decode()).replace(/\r$/, ''));
  if (data.length) yield data.join('\n');
}

module.exports = { sseData };

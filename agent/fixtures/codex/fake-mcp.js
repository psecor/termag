#!/usr/bin/env node
'use strict';
// A stand-in MCP server over streamable HTTP (recording fixtures only; no test runs it): `count` tools, the first
// lookup_widget_inventory and the rest filler with schemas of a real connector's size, so a recording shows what
// Codex sends of a big connector. Answers initialize, tools/list and tools/call (JSON, no stream); logs each message.
//   node fake-mcp.js <port> <count> [log.jsonl]    (port 0 picks one; the port goes to stdout)
const http = require('http');
const fs = require('fs');

const [port, count, log] = process.argv.slice(2);
const params = i => Object.fromEntries(Array.from({ length: 8 }, (_, k) => [`param_${k}`, { type: 'string', description: `Parameter ${k} of tool ${i}, which controls aspect ${k} of the operation in detail.` }]));
const tools = Array.from({ length: Number(count) || 200 }, (_, i) => (i === 0
  ? { name: 'lookup_widget_inventory', description: 'Look up the inventory count of a widget by its SKU in the warehouse.', inputSchema: { type: 'object', properties: params(i), required: ['param_0'] } }
  : { name: `tool_${i}`, description: `Synthetic tool ${i} that does task ${i} with many options. `.repeat(6), inputSchema: { type: 'object', properties: params(i), required: ['param_0'] } }));

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    let m;
    try { m = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
    if (log) fs.appendFileSync(log, `${JSON.stringify({ method: m.method, ...(m.params?.name && { name: m.params.name, args: m.params.arguments }) })}\n`);
    if (m.id == null) { res.writeHead(202); res.end(); return; }
    let result = {};
    if (m.method === 'initialize') result = { protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1' } };
    else if (m.method === 'tools/list') result = { tools };
    else if (m.method === 'tools/call') result = { content: [{ type: 'text', text: `inventory for ${JSON.stringify(m.params.arguments)}: 42 units` }] };
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'probe' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
  });
});
server.listen(Number(port) || 0, '127.0.0.1', () => process.stdout.write(`listening on ${server.address().port}\n`));

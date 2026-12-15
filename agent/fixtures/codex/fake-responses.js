#!/usr/bin/env node
'use strict';
// A stand-in for OpenAI's Responses API (recording fixtures and demos only; no test needs it): what a real
// `codex app-server` talks to when a model provider points at it, so the real Codex binary runs a whole turn
// (its tools, sandbox, approvals and events) without an OpenAI login. Each POST /v1/responses answers the next
// reply of the scenario as a server-sent event stream, the way the Responses API streams one. Which reply is the
// request's: the number of tool outputs after its last user message (a turn's first request gets the first, the
// one after its first tool call the second, …); past the end, the last again. So every turn plays the scenario.
//   node fake-responses.js <port> <scenario.json> [requests.jsonl] [--bodies]
//   (port 0 picks one; the port it listens on goes to stdout. --bodies logs each request's body too.)
//   scenario: { replies: [[ { text } | { reasoning } | { call: { name, arguments, namespace? } } | { custom: { name, input } }
//     | { search: { query, limit? } } ], …] }   (search: a client-executed tool_search call, record-tool-search.js)
// Codex points at it with (codex-app.js passes no -c of its own):
//   -c model_provider=fake -c 'model_providers.fake={name="fake",base_url="http://127.0.0.1:<port>/v1",wire_api="responses"}'
const http = require('http');
const fs = require('fs');

const [port, scenarioFile, requestLog, bodies] = process.argv.slice(2);
const scenario = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
const usage = { input_tokens: 1200, input_tokens_details: { cached_tokens: 800 }, output_tokens: 60, output_tokens_details: { reasoning_tokens: 12 }, total_tokens: 1260 };
let served = 0;

function events(reply, n) {
  const id = `resp_${n}`;
  const out = [{ type: 'response.created', response: { id } }];
  reply.forEach((part, i) => {
    if (part.text != null) {
      const item = { type: 'message', id: `msg_${n}_${i}`, role: 'assistant', content: [] };
      out.push({ type: 'response.output_item.added', output_index: i, item });
      // Word by word, as the API streams a message.
      for (const w of part.text.match(/\S+\s*/g) || []) out.push({ type: 'response.output_text.delta', item_id: item.id, output_index: i, content_index: 0, delta: w });
      out.push({ type: 'response.output_item.done', output_index: i, item: { ...item, content: [{ type: 'output_text', text: part.text }] } });
    } else if (part.reasoning != null) {
      const item = { type: 'reasoning', id: `rs_${n}_${i}`, summary: [] };
      out.push({ type: 'response.output_item.added', output_index: i, item });
      out.push({ type: 'response.reasoning_summary_part.added', item_id: item.id, output_index: i, summary_index: 0, part: { type: 'summary_text', text: '' } });
      out.push({ type: 'response.reasoning_summary_text.delta', item_id: item.id, output_index: i, summary_index: 0, delta: part.reasoning });
      out.push({ type: 'response.output_item.done', output_index: i, item: { ...item, summary: [{ type: 'summary_text', text: part.reasoning }] } });
    } else if (part.call) {
      const item = { type: 'function_call', id: `fc_${n}_${i}`, call_id: `call_${n}_${i}`, name: part.call.name, ...(part.call.namespace && { namespace: part.call.namespace }), arguments: JSON.stringify(part.call.arguments) };
      out.push({ type: 'response.output_item.added', output_index: i, item: { ...item, arguments: '' } });
      out.push({ type: 'response.output_item.done', output_index: i, item });
    } else if (part.search) {
      const item = { type: 'tool_search_call', id: `ts_${n}_${i}`, call_id: `ts_${n}_${i}`, execution: 'client', status: 'completed', arguments: part.search };
      out.push({ type: 'response.output_item.added', output_index: i, item });
      out.push({ type: 'response.output_item.done', output_index: i, item });
    } else if (part.custom) {
      const item = { type: 'custom_tool_call', id: `ctc_${n}_${i}`, call_id: `call_${n}_${i}`, name: part.custom.name, input: part.custom.input };
      out.push({ type: 'response.output_item.added', output_index: i, item: { ...item, input: '' } });
      out.push({ type: 'response.output_item.done', output_index: i, item });
    }
  });
  out.push({ type: 'response.completed', response: { id, usage } });
  return out;
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (requestLog) fs.appendFileSync(requestLog, `${JSON.stringify({ method: req.method, url: req.url, bytes: body.length, ...(req.headers.authorization && { authSha256: require('crypto').createHash('sha256').update(req.headers.authorization).digest('hex') }), ...(bodies === '--bodies' && { body }) })}\n`);
    if (req.method !== 'POST' || !req.url.endsWith('/responses')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [] }));
      return;
    }
    let input = [];
    try { input = JSON.parse(body).input || []; } catch { /* none */ }
    const lastUser = input.map(i => i && i.type === 'message' && i.role === 'user').lastIndexOf(true);
    const prompt = input[lastUser]?.content?.find(part => part.type === 'input_text')?.text;
    const scripted = scenario.prompts?.find(item => typeof prompt === 'string' && prompt.startsWith(item.prefix));
    const replies = scripted?.replies || scenario.replies || [[{ text: 'Done.' }]];
    const outputs = input.slice(lastUser + 1).filter(i => i && /(_call|tool_search)_output$/.test(i.type)).length;
    const reply = replies[Math.min(outputs, replies.length - 1)];
    served += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const evs = events(reply, served);
    // A little apart, so a client sees a stream rather than one burst.
    let i = 0;
    const next = () => {
      if (i >= evs.length) { res.end(); return; }
      const e = evs[i++];
      res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      setTimeout(next, scripted?.delayMs ?? scenario.delayMs ?? 40);
    };
    next();
  });
});
server.listen(Number(port), '127.0.0.1', () => process.stdout.write(`listening on ${server.address().port}\n`));

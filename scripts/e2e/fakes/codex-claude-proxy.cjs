'use strict';

// Local TLS fixture for the regular chat path with the installed Codex app-server.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createServer } = require('node:https');
const { join } = require('node:path');
const { EventStreamCodec } = require('../../../agent/node_modules/@smithy/core/event-streams');
const { TITLE_SYSTEM_PROMPT } = require('../../../agent/session-title');
const { HEADING_SYSTEM_PROMPT } = require('../../../agent/tool-group-headings');

const [port, cert, key, stack] = process.argv.slice(2);
const fireworksRouter = 'accounts/fireworks/routers/fixture';
const profile = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
const codec = new EventStreamCodec(bytes => Buffer.from(bytes).toString(), text => Buffer.from(text));
const headers = { ':message-type': { type: 'string', value: 'event' }, ':event-type': { type: 'string', value: 'chunk' } };
const spec = [
  { op: 'add', path: '/root', value: 'plan' },
  { op: 'add', path: '/elements/plan', value: { type: 'Card', props: { title: 'Choose a migration plan' }, children: ['choose-plan'] } },
  { op: 'add', path: '/elements/choose-plan', value: { type: 'Button', props: { label: 'Choose shadow table' }, on: { press: { action: 'choose', params: { label: 'shadow table', value: 'shadow' } } } } },
].map(value => JSON.stringify(value)).join('\n');

createServer({ cert: readFileSync(cert), key: readFileSync(key) }, async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    const { token } = JSON.parse(readFileSync(join(stack, 'boxes/box-1/home/.termag/agent.config.json'), 'utf8'));
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    if (req.url === '/fireworks/inference/v1/chat/completions') {
      return fireworksReply(body, res);
    }
    assert.equal(req.url, `/model/${encodeURIComponent(profile)}/invoke-with-response-stream`);
    assert.equal(body.anthropic_version, 'bedrock-2023-05-31');
    const blocks = body.messages.flatMap(message => message.content);
    const system = body.system?.map(block => block.text).join('\n') ?? '';
    let label = null;
    if (system === TITLE_SYSTEM_PROMPT) label = 'Compare migration plans';
    if (system === HEADING_SYSTEM_PROMPT) label = 'Inspect the migration plans';
    const toolName = body.tools?.find(({ name }) => ['exec_command', 'shell_command', 'shell'].includes(name))?.name;
    const results = blocks.filter(block => block.type === 'tool_result' && JSON.stringify(block).includes('migration-fixture-output'));
    const action = blocks.find(block => block.type === 'text' && block.text.includes('```ui-action') && block.text.includes('choose-plan'));
    const pdfFollowUp = !label && blocks.some(block => block.text?.includes('Follow up on the same PDF'));
    const pdfOpening = !label && blocks.some(block => block.text?.includes('Keep this PDF in context for my next turn'));
    if (pdfOpening || pdfFollowUp) {
      const documents = blocks.filter(block => block.type === 'document');
      assert.deepEqual(documents.map(document => document.source), [{
        type: 'base64', media_type: 'application/pdf', data: Buffer.from('%PDF-1.7\n').toString('base64'),
      }]);
      assert.doesNotMatch(JSON.stringify(body), /termag-pdf-v1/);
    }
    const useTool = !label && !pdfOpening && !pdfFollowUp && toolName && results.length < 2;
    const text = label ?? (pdfFollowUp ? 'Claude received the original PDF on this resumed thread.'
      : pdfOpening ? 'Claude received the attached PDF.'
        : action ? 'Claude received your choice on the resumed Codex thread.' : `\`\`\`spec\n${spec}\n\`\`\``);
    if (!label && toolName) assert.match(system, /ui-action/);
    if (action) assert.equal(results.length, 2);
    const id = `toolu_plan_${results.length}`;
    const cmd = 'printf migration-fixture-output';
    const args = JSON.stringify(toolName === 'exec_command' ? { cmd } : { command: cmd });
    res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' });
    const event = value => res.write(codec.encode({ headers, body: Buffer.from(JSON.stringify({ bytes: Buffer.from(JSON.stringify(value)).toString('base64') })) }));
    event({ type: 'message_start', message: { role: 'assistant', usage: { input_tokens: 12, output_tokens: 0 } } });
    event({ type: 'content_block_start', index: 0, content_block: useTool ? { type: 'tool_use', id, name: toolName, input: {} } : { type: 'text', text: '' } });
    event({ type: 'content_block_delta', index: 0, delta: useTool ? { type: 'input_json_delta', partial_json: args } : { type: 'text_delta', text } });
    event({ type: 'content_block_stop', index: 0 });
    event({ type: 'message_delta', delta: { stop_reason: useTool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 4 } });
    event({ type: 'message_stop' });
    res.end();
    console.log(label ? `Same profile label: ${label}` : useTool ? `Tool request ${id}` : `Completed ${action ? 'resumed action' : 'opening turn'}`);
  } catch (error) {
    // Report only the assertion class so the fixture's generated box bearer stays out of logs.
    console.error(`Claude fixture rejected ${error.name}`);
    if (res.headersSent) res.destroy();
    else res.writeHead(400).end();
  }
}).listen(Number(port), '127.0.0.1');

function fireworksReply(body, res) {
  assert.equal(body.model, fireworksRouter);
  assert.equal(body.stream, true);
  const userIndex = body.messages.findLastIndex(message => message.role === 'user');
  const hasToolResult = body.messages.slice(userIndex + 1).some(message => message.role === 'tool'
    && String(message.content).includes('fireworks-browser-tool'));
  const compact = !body.tools?.length;
  const useTool = !compact && !hasToolResult;
  const afterCompact = JSON.stringify(body.messages).includes('Fireworks browser compact summary');
  const choice = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
  const args = JSON.stringify({ cmd: 'printf fireworks-browser-tool' });
  const reply = compact ? 'Fireworks browser compact summary'
    : afterCompact ? 'Fireworks resumed after compact.' : 'Fireworks fixture tool completed.';
  const chunks = useTool ? [choice({ tool_calls: [{ index: 0, id: 'call_browser', type: 'function',
    function: { name: 'exec_command', arguments: args.slice(0, 12) } }] }),
  choice({ tool_calls: [{ index: 0, function: { arguments: args.slice(12) } }] })] : [choice({ content: reply })];
  chunks.push(choice({}, useTool ? 'tool_calls' : 'stop'), { choices: [], usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 } }, '[DONE]');
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const chunk of chunks) res.write(`data: ${typeof chunk === 'string' ? chunk : JSON.stringify(chunk)}\n\n`);
  res.end();
  console.log(compact ? 'Fireworks compact' : useTool ? 'Fireworks tool request' : 'Fireworks retained its tool result');
}

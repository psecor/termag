'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pdfDocuments, pdfInput, readStoredPdf, checkPdfQuota, pdfUsageAfter } = require('./codex-claude-pdf');
const { MAX_IMAGE_BYTES, PDF } = require('./chat-images');
const { toBedrockMessages } = require('./claude-responses/request');

const pdf = Buffer.from('%PDF-1.4\n/Type /Page\n0 0 20 20 re f\n%%EOF');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const id = hash(pdf);
const key = '1'.repeat(64);
const model = 'us.anthropic.claude-sonnet-5-5';
const message = (text, role = 'user') => ({ type: 'message', role, content: [{ type: 'input_text', text }] });
const body = (...input) => ({ model, store: false, stream: true, input });
const marked = pdfInput('Review the figure', [id], key);

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-pdf-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filename = path.join(directory, `${id}.pdf`);
  fs.writeFileSync(filename, pdf);
  return { directory, filename, key };
}

test('only the original user input resolves to a native Messages PDF document', t => {
  const config = fixture(t);
  const convert = (input, settings = config) => toBedrockMessages(input, model, settings).messagesRequest.messages;
  const result = convert(body(message(marked), message('Synthetic answer', 'assistant')));
  assert.deepEqual(result[0].content, [
    { type: 'document', source: { type: 'base64', media_type: PDF, data: pdf.toString('base64') } },
    { type: 'text', text: 'Review the figure' },
  ]);
  assert.equal(convert(body(message('Hello'), message(marked, 'assistant')))[1].content[0].type, 'text');
  assert.throws(() => convert(body(message(marked.replace('Review the figure', 'Another message')))), /PDF attachment/);
  assert.throws(() => convert(body(message(marked)), { ...config, key: '2'.repeat(64) }), /PDF attachment/);
  assert.throws(() => convert(body(message(`copied text\n${marked}`))), /PDF attachment/);
  assert.throws(() => convert(body(...Array.from({ length: 6 }, () => message(marked)))), /PDF attachment/);
  assert.throws(() => convert(body({ ...message(null), content: [{ type: 'input_file', file_url: 'file:///etc/passwd' }] })), /Unsupported/);
  assert.throws(() => pdfInput(marked, [], key), /Reserved/);
  fs.writeFileSync(config.filename, '%PDF-changed');
  assert.throws(() => convert(body(message(marked))), /PDF attachment/);
  fs.unlinkSync(config.filename);
  assert.throws(() => convert(body(message(marked))), /PDF attachment/);
});

test('chat attachment lookup refuses paths, symlinks, wrong types, encrypted and oversized PDFs', t => {
  const config = fixture(t);
  assert.deepEqual(readStoredPdf(config.directory, id), pdf);
  assert.throws(() => readStoredPdf(config.directory, '../secret'));
  fs.unlinkSync(config.filename);
  fs.symlinkSync('/dev/null', config.filename);
  assert.throws(() => readStoredPdf(config.directory, id));
  for (const bytes of [Buffer.from('not a PDF'), Buffer.from('%PDF-1.4\n/Encrypt true'), Buffer.alloc(MAX_IMAGE_BYTES + 1)]) {
    const badId = hash(bytes);
    fs.writeFileSync(path.join(config.directory, `${badId}.pdf`), bytes);
    assert.throws(() => pdfDocuments(config)(pdfInput('', [badId], key)));
  }
  assert.throws(() => checkPdfQuota(config.directory, Array.from({ length: 6 }, (_, index) => ({ mediaType: PDF, buf: Buffer.from(`%PDF-${index}`) }))), /storage allowance/);
});


test('repeated attachments count against the admitted replay allowance', () => {
  const repeated = [{ mediaType: PDF, buf: pdf }];
  let usage = null;
  for (let i = 0; i < 5; i++) usage = pdfUsageAfter(usage, repeated);
  assert.deepEqual(usage, { count: 5, bytes: 5 * pdf.length });
  assert.throws(() => pdfUsageAfter(usage, repeated), /replay allowance/);
});

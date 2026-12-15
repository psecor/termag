'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { decodeImages, MAX_IMAGE_BYTES, PDF } = require('./chat-images');

const PREFIX = '[termag-pdf-v1:';
const MARKER = /^\[termag-pdf-v1:([0-9a-f]{64}):([0-9a-f]{64})\]$/;
const MAX_PDF_BYTES = 8 * 1024 * 1024;
const MAX_DOCUMENTS = 5;
const HASH = /^[0-9a-f]{64}$/;
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const sign = (key, id, index, text) => crypto.createHmac('sha256', key).update(JSON.stringify([id, index, text])).digest('hex');
const same = (a, b) => Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function hasPdfMarker(text) {
  return typeof text === 'string' && text.includes(PREFIX);
}

function withoutPdfMarkers(text) {
  return hasPdfMarker(text) ? text.split('\n').filter(line => !MARKER.test(line)).join('\n') : text;
}

function pdfInput(text, ids, key) {
  if (hasPdfMarker(text)) throw new Error('Reserved PDF attachment reference');
  const markers = (ids ?? []).map((id, index) => {
    if (!key || !HASH.test(id)) throw new Error('PDF attachment is unavailable');
    return `${PREFIX}${id}:${sign(key, id, index, text || '')}]`;
  });
  return [...markers, ...(text ? [text] : [])].join('\n');
}

/** A request-local decoder. The adapter invokes this only for user input text. */
function pdfDocuments(config) {
  let bytes = 0;
  let count = 0;
  return text => {
    if (!hasPdfMarker(text)) return text ? [{ type: 'text', text }] : [];
    if (!config || !HASH.test(config.key) || !path.isAbsolute(config.directory)) throw new Error('PDF transport is unavailable');
    const lines = text.split('\n');
    const references = [];
    while (lines[0]?.startsWith(PREFIX)) {
      const reference = MARKER.exec(lines.shift());
      if (!reference) throw new Error('Invalid PDF attachment reference');
      references.push(reference);
    }
    const message = lines.join('\n');
    if (!references.length || hasPdfMarker(message)) throw new Error('Invalid PDF attachment reference');
    const documents = references.map(([, id, mac], index) => {
      if (!same(mac, sign(config.key, id, index, message)) || ++count > MAX_DOCUMENTS) throw new Error('Invalid PDF attachment reference');
      const pdf = readStoredPdf(config.directory, id);
      if (sha(pdf) !== id || (bytes += pdf.length) > MAX_PDF_BYTES) throw new Error('PDF attachment exceeds its allowance');
      const data = pdf.toString('base64');
      if (decodeImages([{ data }])[0].mediaType !== PDF) throw new Error('Invalid PDF attachment');
      return { type: 'document', source: { type: 'base64', media_type: PDF, data } };
    });
    return [...documents, ...(message ? [{ type: 'text', text: message }] : [])];
  };
}

// Accept only files minted by the chat attachment store. A replaced symlink, special file,
// oversized file or changed bytes will fail before anything leaves the box.
function readStoredPdf(directory, id) {
  if (!HASH.test(id)) throw new Error('Invalid PDF attachment reference');
  const fd = fs.openSync(path.join(directory, `${id}.pdf`), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) throw new Error('Invalid PDF attachment');
    const bytes = Buffer.alloc(stat.size + 1);
    const read = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (read !== stat.size) throw new Error('Invalid PDF attachment');
    return bytes.subarray(0, read);
  } finally { fs.closeSync(fd); }
}

function checkPdfQuota(directory, attachments) {
  const incoming = attachments.filter(attachment => attachment.mediaType === PDF);
  if (!incoming.length) return;
  const records = new Map();
  if (fs.existsSync(directory)) {
    for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
      const id = item.name.slice(0, -4);
      if (!item.isFile() || !item.name.endsWith('.pdf') || !HASH.test(id)) continue;
      records.set(id, fs.lstatSync(path.join(directory, item.name)).size);
    }
  }
  for (const attachment of incoming) records.set(sha(attachment.buf), attachment.buf.length);
  if (records.size > MAX_DOCUMENTS || [...records.values()].reduce((sum, bytes) => sum + bytes, 0) > MAX_PDF_BYTES) {
    throw new Error('image-refused: This chat has reached its PDF storage allowance. Start a new chat for more PDFs.');
  }
}

/** Bound the admitted history as well as unique stored files. Repeated PDFs still occupy wire space. */
function pdfUsageAfter(previous, attachments) {
  const incoming = attachments.filter(attachment => attachment.mediaType === PDF);
  if (!incoming.length) return null;
  const count = (previous?.count ?? 0) + incoming.length;
  const bytes = incoming.reduce((total, attachment) => total + attachment.buf.length, previous?.bytes ?? 0);
  if (count > MAX_DOCUMENTS || bytes > MAX_PDF_BYTES) {
    throw new Error('image-refused: This chat has reached its PDF replay allowance. Start a new chat for more PDFs.');
  }
  return { count, bytes };
}

module.exports = { checkPdfQuota, pdfUsageAfter, hasPdfMarker, withoutPdfMarkers, pdfInput, pdfDocuments, readStoredPdf, MAX_PDF_BYTES, MAX_DOCUMENTS };

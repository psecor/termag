'use strict';
/**
 * Images in simple-UI chat messages. The
 * backend sends them with chat-send as base64; they are kept on this box
 * under ~/.termag/chat-images/<chat key>/<sha256>.<ext>, named by their own
 * bytes, and go to Claude as stream-json image content blocks, which Claude
 * Code passes to the model as images (a file path in a text prompt would
 * need a Read call, which an untrusted turn may not be allowed).
 *
 * Claude Code's transcript keeps each image's base64. Events and history
 * leave this box with that data swapped for a `termag` source naming the
 * stored file, which the browser fetches through GET /api/projects/:id/image
 * (the read-image RPC), so a chat's frames and history stay small.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { sniffImageMime } = require('./read-image');

// chat-pdfs-v1: a send's images may also be PDFs, which go to Claude as document blocks.
const CAPABILITIES = ['chat-images-v1', 'chat-pdfs-v1'];
const PDF = 'application/pdf';
const MAX_IMAGES = 4;
// The Messages API reads at most 100 pages of a PDF.
const MAX_PDF_PAGES = 100;
// The Messages API takes at most 5 MB of base64 per image.
const MAX_IMAGE_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4);
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', [PDF]: 'pdf' };
const ID_RE = /^[0-9a-f]{64}$/;
const IMAGES_ROOT = '.termag/chat-images';

/** A PDF's own bytes start with `%PDF-`. */
function isPdf(buf) {
  return buf.length >= 5 && buf.toString('latin1', 0, 5) === '%PDF-';
}

/**
 * Why the Messages API would refuse this PDF, or null. A refused document
 * stays in the Claude Code session and goes with every later turn, so it
 * is refused here instead. The page count is a scan for page objects: one
 * in compressed object streams counts as none, which passes.
 */
function pdfRefusal(buf) {
  const text = buf.toString('latin1');
  if (/\/Encrypt\b/.test(text)) return 'is an encrypted PDF';
  const pages = (text.match(/\/Type\s*\/Page(?![A-Za-z])/g) || []).length;
  if (pages > MAX_PDF_PAGES) return `has more than ${MAX_PDF_PAGES} pages`;
  return null;
}

/** What `buf` is as an attachment: an image type, a PDF, or null. */
function sniffAttachmentMime(buf) {
  return sniffImageMime(buf) || (isPdf(buf) ? PDF : null);
}

/**
 * Where a chat's images live, as the path the browser asks read-image for: `~/` under the home, else absolute.
 * `root` is the store's folder (state-dir.js), `~/.termag/chat-images` by default.
 */
function homePath(chatKey, id, mediaType, { home = null, root = null } = {}) {
  const rel = home && root ? path.relative(home, root) : IMAGES_ROOT;
  const base = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `~/${rel}` : root;
  return `${base}/${chatKey}/${id}.${EXT[mediaType]}`;
}

/**
 * The images a chat-send carries, checked: at most MAX_IMAGES, each base64
 * of a PNG, JPEG, GIF, WebP or PDF (by its bytes, not the declared type) of
 * at most MAX_IMAGE_BYTES; a PDF also passes pdfRefusal. Returns the decoded images; throws `image-refused:`.
 */
function decodeImages(images) {
  if (images == null) return [];
  if (!Array.isArray(images)) throw new Error('image-refused: images must be a list');
  if (images.length > MAX_IMAGES) throw new Error(`image-refused: at most ${MAX_IMAGES} images per message`);
  return images.map((img, i) => {
    const data = img && typeof img.data === 'string' ? img.data : null;
    if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error(`image-refused: image ${i + 1} is not base64`);
    const buf = Buffer.from(data, 'base64');
    if (buf.length > MAX_IMAGE_BYTES) throw new Error(`image-refused: image ${i + 1} is larger than ${MAX_IMAGE_BYTES} bytes`);
    const mediaType = sniffAttachmentMime(buf);
    if (!mediaType) throw new Error(`image-refused: image ${i + 1} is not a PNG, JPEG, GIF, WebP or PDF`);
    const refused = mediaType === PDF ? pdfRefusal(buf) : null;
    if (refused) throw new Error(`image-refused: image ${i + 1} ${refused}`);
    const name = mediaType === PDF ? attachmentName(img.name) : null;
    return { buf, mediaType, ...(name ? { name } : {}) };
  });
}

/** A PDF's file name as sent, made safe to keep as its document title, or null. */
function attachmentName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);
  return name || null;
}

/** `root`: the images folder, `chat-images` under the agent's state folder (state-dir.js). */
function createImageStore(home, fsImpl = fs, root = path.join(home, IMAGES_ROOT)) {
  const dirFor = chatKey => path.join(root, chatKey);
  const fileFor = (chatKey, id, mediaType) => path.join(dirFor(chatKey), `${id}.${EXT[mediaType]}`);

  /** Keep one image for a chat; returns its reference. Idempotent: the name is the bytes' hash. */
  function save(chatKey, buf, mediaType, name = null) {
    const id = crypto.createHash('sha256').update(buf).digest('hex');
    const file = fileFor(chatKey, id, mediaType);
    if (!fsImpl.existsSync(file)) {
      fsImpl.mkdirSync(dirFor(chatKey), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fsImpl.writeFileSync(tmp, buf, { mode: 0o600 });
      fsImpl.renameSync(tmp, file);
    }
    return { id, mediaType, path: homePath(chatKey, id, mediaType, { home, root }), ...(name ? { name } : {}) };
  }

  /** The stream-json image (or, for a PDF, document) block for a stored reference, or null when the file is gone. */
  function block(chatKey, ref) {
    if (!ref || !ID_RE.test(ref.id) || !EXT[ref.mediaType]) return null;
    let buf;
    try { buf = fsImpl.readFileSync(fileFor(chatKey, ref.id, ref.mediaType)); } catch { return null; }
    const source = { type: 'base64', media_type: ref.mediaType, data: buf.toString('base64') };
    if (ref.mediaType === PDF) {
      const title = attachmentName(ref.name);
      return { type: 'document', source, ...(title ? { title } : {}) };
    }
    return { type: 'image', source };
  }

  /**
   * The stored copy's absolute path for a reference to an image (not a PDF), or null when it is not one or the file
   * is gone: what a Codex turn hands Codex as a `localImage` input (chat-codex-images-v1).
   */
  function imageFile(chatKey, ref) {
    if (!ref || !ID_RE.test(String(ref.id)) || !EXT[ref.mediaType] || ref.mediaType === PDF) return null;
    const file = fileFor(chatKey, ref.id, ref.mediaType);
    return fsImpl.existsSync(file) ? file : null;
  }

  /**
   * A message's content with every base64 image or PDF (its own, or one
   * inside a tool result) replaced by a reference to the stored copy, saved
   * on the way when this box does not have it yet (one Read returned).
   */
  function strip(chatKey, content) {
    if (!Array.isArray(content)) return content;
    let changed = false;
    const out = content.map(part => {
      if (part && part.type === 'image' && part.source && part.source.type === 'base64' && typeof part.source.data === 'string') {
        const buf = Buffer.from(part.source.data, 'base64');
        const mediaType = sniffImageMime(buf);
        changed = true;
        if (!mediaType) return { type: 'image', source: { type: 'termag', media_type: part.source.media_type || null, path: null } };
        const ref = save(chatKey, buf, mediaType);
        return { type: 'image', source: { type: 'termag', media_type: mediaType, id: ref.id, path: ref.path } };
      }
      if (part && part.type === 'document' && part.source && part.source.type === 'base64' && part.source.data) {
        const buf = Buffer.from(String(part.source.data), 'base64');
        const title = attachmentName(part.title);
        changed = true;
        if (!isPdf(buf)) return { type: 'document', source: { type: 'termag', media_type: part.source.media_type || null, path: null }, ...(title ? { title } : {}) };
        const ref = save(chatKey, buf, PDF);
        return { type: 'document', source: { type: 'termag', media_type: PDF, id: ref.id, path: ref.path }, ...(title ? { title } : {}) };
      }
      if (part && part.type === 'tool_result' && Array.isArray(part.content)) {
        const inner = strip(chatKey, part.content);
        if (inner !== part.content) { changed = true; return { ...part, content: inner }; }
      }
      return part;
    });
    return changed ? out : content;
  }

  /** A stream-json event or transcript entry, with its message's images stripped. */
  function stripEvent(chatKey, ev) {
    if (!ev || ev.type !== 'user' || !ev.message || !Array.isArray(ev.message.content)) return ev;
    const content = strip(chatKey, ev.message.content);
    return content === ev.message.content ? ev : { ...ev, message: { ...ev.message, content } };
  }

  function hasPdf(chatKey) {
    try {
      return fsImpl.readdirSync(dirFor(chatKey), { withFileTypes: true })
        .some(entry => entry.isFile() && entry.name.endsWith('.pdf') && ID_RE.test(entry.name.slice(0, -4)));
    } catch (err) {
      if (err.code === 'ENOENT') return false;
      throw err;
    }
  }

  return { save, block, imageFile, strip, stripEvent, hasPdf };
}

/**
 * A message's images as the chat keeps them in history: `termag` references to this store's copies, never their
 * bytes, for a transcript the runner writes itself (chat-turn.js createTranscriptTee, Codex's).
 */
function refBlocks(refs) {
  if (!Array.isArray(refs)) return [];
  return refs.filter(r => r && ID_RE.test(String(r.id)) && Object.hasOwn(EXT, r.mediaType) && typeof r.path === 'string')
    .map(r => ({ type: r.mediaType === PDF ? 'document' : 'image',
      source: { type: 'termag', media_type: r.mediaType, id: r.id, path: r.path },
      ...(r.mediaType === PDF && attachmentName(r.name) ? { title: attachmentName(r.name) } : {}) }));
}

/** A user message's content: its images (and PDFs) first, then its text (the order the Messages API recommends). */
function userContent(text, blocks) {
  if (!blocks || !blocks.length) return text;
  return [...blocks, ...(text ? [{ type: 'text', text }] : [])];
}

module.exports = { CAPABILITIES, MAX_IMAGES, MAX_IMAGE_BYTES, MAX_PDF_PAGES, PDF, createImageStore, decodeImages, homePath, refBlocks, sniffAttachmentMime, userContent };

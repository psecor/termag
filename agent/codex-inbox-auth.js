'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createPublicKey, generateKeyPairSync, sign, verify } = require('node:crypto');

function message(turn, name, payload) {
  return Buffer.from(JSON.stringify([turn, name, payload]));
}

/** The private key belongs to the runner process. The driver gets only the public key and its turn ID. */
function createInboxSigner() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const encoded = publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  return {
    binding: turn => `${encoded}.${turn}`,
    seal(turn, name, job) {
      const payload = JSON.stringify(job);
      return { payload, signature: sign(null, message(turn, name, payload), privateKey).toString('base64url') };
    },
  };
}

function inboxVerifier(binding) {
  const match = typeof binding === 'string' && /^([\w-]{59})\.([a-z0-9-]{1,60})$/.exec(binding);
  if (!match) return null;
  try {
    const key = createPublicKey({ key: Buffer.from(match[1], 'base64url'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519') return null;
    return (name, value) => {
      if (typeof value?.payload !== 'string' || typeof value.signature !== 'string' || !/^[\w-]{86}$/.test(value.signature)) return null;
      try {
        return verify(null, message(match[2], name, value.payload), key, Buffer.from(value.signature, 'base64url'))
          ? JSON.parse(value.payload) : null;
      } catch { return null; }
    };
  } catch { return null; }
}

// Signed deliveries contain text and attachment references. A bounded regular-file read never waits on a pipe.
function readInboxDelivery(file, verifier) {
  if (!verifier) return null;
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 1024 * 1024) return null;
      const data = Buffer.alloc(stat.size);
      if (fs.readSync(fd, data) !== data.length) return null;
      return verifier(path.basename(file), JSON.parse(data.toString('utf8')));
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

module.exports = { createInboxSigner, inboxVerifier, readInboxDelivery };

// Bind-by-receipt maths, written for this entry: the deterministic
// nonce that links the make.fun entry to the predicted.gg agent.
// nonce = "mf1:" + first 40 chars of lowercase unpadded RFC 4648
// base32(sha256("makefun predicted bind v1\n<slug>\n<account>\n<agent>"))

import { createHash } from 'node:crypto';

const DIGITS = 'abcdefghijklmnopqrstuvwxyz234567';

export function base32Lower(bytes) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += DIGITS[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) out += DIGITS[(acc << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, makefunAccountId, agentId) {
  const preimage = ['makefun predicted bind v1', slug, makefunAccountId, agentId].join('\n');
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

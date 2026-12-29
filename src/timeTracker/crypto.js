import { scrypt as scryptCb, randomBytes, timingSafeEqual, createHash, randomUUID, randomInt } from 'node:crypto';
import { promisify } from 'node:util';
const scrypt = promisify(scryptCb); // off the main thread, so a sign-in never holds up other requests
const OPT = { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
const hash = async pw => { const salt = randomBytes(16); return `s1$${salt.toString('base64')}$${(await scrypt(pw, salt, 32, OPT)).toString('base64')}`; };
let dummy; // equal work for unknown user IDs
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o, 1/l/i
export const crypto = {
  hash,
  async verify(pw, stored) {
    const [, salt, key] = (stored || await (dummy ||= hash(randomBytes(12).toString('hex')))).split('$');
    const ok = timingSafeEqual(await scrypt(pw, Buffer.from(salt, 'base64'), 32, OPT), Buffer.from(key, 'base64'));
    return ok && !!stored;
  },
  token: () => randomBytes(32).toString('base64url'),
  fingerprint: t => createHash('sha256').update(String(t)).digest('hex'),
  uuid: randomUUID,
  tempPassword: () => Array.from({ length: 12 }, (_, i) => (i && i % 4 === 0 ? '-' : '') + ALPHABET[randomInt(ALPHABET.length)]).join(''),
};

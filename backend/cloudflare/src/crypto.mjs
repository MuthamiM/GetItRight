import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';

const TE = new TextEncoder();
const TD = new TextDecoder();

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function hmacHex(algo, key, data) {
  return createHmac(algo, key).update(data).digest('hex');
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = TE.encode(a);
  const bb = TE.encode(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * Hashes new passwords using WebCrypto PBKDF2-SHA256 (10,000 iterations) so
 * registrations and resets complete well within Workers CPU budgets.
 */
export async function hashPassword(password) {
  const pw = String(password || '').slice(0, 256);
  const salt = randomBytes(16);
  const baseKey = await crypto.subtle.importKey('raw', TE.encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 10000, hash: 'SHA-256' },
    baseKey,
    256,
  );
  return `pbkdf2:10000:${Buffer.from(salt).toString('hex')}:${Buffer.from(bits).toString('hex')}`;
}

export async function verifyPassword(plainPassword, storedHash) {
  if (!plainPassword || !storedHash || typeof storedHash !== 'string') return false;
  if (storedHash.startsWith('pbkdf2:')) {
    const parts = storedHash.split(':');
    if (parts.length !== 4) return false;
    const iterations = Number(parts[1]);
    const salt = Buffer.from(parts[2], 'hex');
    const expected = Buffer.from(parts[3], 'hex');
    if (!Number.isInteger(iterations) || iterations < 1000 || salt.length < 8 || expected.length !== 32) {
      return false;
    }
    const baseKey = await crypto.subtle.importKey('raw', TE.encode(String(plainPassword).slice(0, 256)), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      baseKey,
      256,
    );
    const actual = Buffer.from(bits);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }
  if (storedHash.startsWith('$2')) {
    try {
      const pw = String(plainPassword);
      const pwTruncated = Buffer.from(pw, 'utf8').subarray(0, 72).toString('utf8');
      return bcrypt.compareSync(pwTruncated, storedHash);
    } catch {
      return false;
    }
  }
  return false;
}

export function needsPasswordUpgrade(storedHash) {
  return typeof storedHash === 'string' && storedHash.startsWith('$2');
}

function b64UrlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}

function b64UrlDecode(str) {
  return Buffer.from(str, 'base64url');
}

export function createAccessToken(claims, secretKey, expireMinutes = 60) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = b64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64UrlEncode(JSON.stringify({
    ...claims,
    iss: 'getitright-api',
    aud: 'getitright-clients',
    iat: nowSec,
    nbf: nowSec,
    exp: nowSec + expireMinutes * 60,
    jti: b64UrlEncode(randomBytes(18)),
  }));
  const signingInput = `${header}.${payload}`;
  const sig = createHmac('sha256', secretKey).update(signingInput).digest('base64url');
  return `${signingInput}.${sig}`;
}

export function decodeAccessToken(token, secretKey) {
  if (typeof token !== 'string' || !secretKey) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  try {
    const header = JSON.parse(b64UrlDecode(headerB64).toString('utf8'));
    if (header?.alg !== 'HS256') return null;
    const expectedSig = createHmac('sha256', secretKey).update(`${headerB64}.${payloadB64}`).digest('base64url');
    if (!timingSafeEqualStr(sigB64, expectedSig)) return null;
    const payload = JSON.parse(b64UrlDecode(payloadB64).toString('utf8'));
    if (!payload || typeof payload !== 'object') return null;
    const nowSec = Math.floor(Date.now() / 1000);
    for (const reqField of ['exp', 'iat', 'nbf', 'iss', 'aud', 'jti']) {
      if (payload[reqField] === undefined || payload[reqField] === null) return null;
    }
    if (payload.iss !== 'getitright-api' || payload.aud !== 'getitright-clients') return null;
    if (Number(payload.nbf) > nowSec + 5 || Number(payload.exp) <= nowSec) return null;
    return payload;
  } catch {
    return null;
  }
}

export function generateMerkleReceipt(pollId, optionIndex, voterPseudonym, timestamp) {
  const payload = `${pollId}:${optionIndex}:${voterPseudonym}:${timestamp}:${randomBytes(32).toString('hex')}`;
  return '0x' + sha256Hex(payload);
}

/**
 * Python `cryptography.fernet.Fernet`-compatible AES-128-CBC + HMAC-SHA256
 * so existing `BrowserStorageSnapshots` / `GoogleProfileConsents` decrypt identically.
 */
function decodeFernetKey(b64Key) {
  const normalized = String(b64Key || '').trim().replace(/-/g, '+').replace(/_/g, '/');
  const raw = Buffer.from(normalized, 'base64');
  if (raw.length !== 32) throw new Error('Invalid Fernet key length');
  return { signingKey: raw.subarray(0, 16), encKey: raw.subarray(16, 32) };
}

function legacyFernetKey(secretKey) {
  const digest = createHash('sha256').update(`icapsq-browser-storage:${secretKey}`).digest();
  return { signingKey: digest.subarray(0, 16), encKey: digest.subarray(16, 32) };
}

export async function encryptFernetJson(value, fernetKeyStr) {
  const { signingKey, encKey } = decodeFernetKey(fernetKeyStr);
  const plaintext = TE.encode(JSON.stringify(value));
  const iv = randomBytes(16);
  const aesKey = await crypto.subtle.importKey('raw', encKey, 'AES-CBC', false, ['encrypt']);
  const ciphertext = Buffer.from(await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, aesKey, plaintext));

  const tsBuf = Buffer.alloc(8);
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  tsBuf.writeBigUInt64BE(nowSec);
  const body = Buffer.concat([Buffer.from([0x80]), tsBuf, iv, ciphertext]);

  const hmacKey = await crypto.subtle.importKey('raw', signingKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = Buffer.from(await crypto.subtle.sign('HMAC', hmacKey, body));
  const token = Buffer.concat([body, mac]).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
  return `v2:${token}`;
}

async function decryptFernetToken(tokenStr, keys) {
  const b64 = String(tokenStr || '').trim().replace(/-/g, '+').replace(/_/g, '/');
  const raw = Buffer.from(b64, 'base64');
  if (raw.length < 1 + 8 + 16 + 16 + 32 || raw[0] !== 0x80) throw new Error('Bad token');
  const body = raw.subarray(0, raw.length - 32);
  const mac = raw.subarray(raw.length - 32);
  const hmacKey = await crypto.subtle.importKey('raw', keys.signingKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify('HMAC', hmacKey, mac, body);
  if (!valid) throw new Error('Invalid HMAC');
  const iv = body.subarray(9, 25);
  const ciphertext = body.subarray(25);
  const aesKey = await crypto.subtle.importKey('raw', keys.encKey, 'AES-CBC', false, ['decrypt']);
  const plaintext = Buffer.from(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, aesKey, ciphertext));
  return JSON.parse(TD.decode(plaintext));
}

export async function decryptFernetJson(encryptedJson, fernetKeyStr, secretKey) {
  try {
    if (String(encryptedJson || '').startsWith('v2:')) {
      return await decryptFernetToken(encryptedJson.slice(3), decodeFernetKey(fernetKeyStr));
    }
    return await decryptFernetToken(encryptedJson, legacyFernetKey(secretKey));
  } catch {
    return { unavailable: 'Data key changed or stored data is unreadable' };
  }
}

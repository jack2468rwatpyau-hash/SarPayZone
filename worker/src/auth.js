import bcrypt from 'bcryptjs';

if (typeof bcrypt.setRandomFallback === 'function') {
  bcrypt.setRandomFallback((length) => {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return Array.from(bytes);
  });
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const base64UrlEncode = (value) => {
  const bytes = value instanceof Uint8Array ? value : encoder.encode(String(value));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
};

const base64UrlDecode = (value) => {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
};

const encodeJson = (value) => base64UrlEncode(encoder.encode(JSON.stringify(value)));
const decodeJson = (value) => JSON.parse(decoder.decode(base64UrlDecode(value)));

const timingSafeEqual = (left, right) => {
  if (left.length !== right.length) return false;
  let result = 0;
  for (let index = 0; index < left.length; index += 1) result |= left[index] ^ right[index];
  return result === 0;
};

const signHs256 = async (input, secret) => {
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(input)));
};

export async function signToken(payload, secret, expiresInSeconds = 7 * 24 * 60 * 60) {
  if (!secret || secret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
  const header = encodeJson({ alg: 'HS256', typ: 'JWT' });
  const body = encodeJson({ ...payload, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + expiresInSeconds });
  const input = `${header}.${body}`;
  const signature = base64UrlEncode(await signHs256(input, secret));
  return `${input}.${signature}`;
}

export async function verifyToken(token, secret) {
  if (!secret || secret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const [header, body, signature] = parts;
  try {
    const decodedHeader = decodeJson(header);
    const payload = decodeJson(body);
    if (decodedHeader.alg !== 'HS256' || decodedHeader.typ !== 'JWT') return null;
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    const expected = await signHs256(`${header}.${body}`, secret);
    if (!timingSafeEqual(expected, base64UrlDecode(signature))) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function hashPassword(password) {
  return bcrypt.hash(password, 12);
}

export async function comparePassword(password, hash) {
  return bcrypt.compare(password, hash);
}

export const normalizePhone = (value) => {
  let phone = String(value || '').replace(/[\s-]/g, '');
  if (phone.startsWith('+95')) phone = `0${phone.slice(3)}`;
  else if (phone.startsWith('95')) phone = `0${phone.slice(2)}`;
  return phone;
};

export const publicUser = (row) => {
  if (!row) return null;
  const { password_hash: _passwordHash, ...safe } = row;
  return safe;
};

export const getBearerToken = (request) => {
  const value = request.headers.get('authorization') || '';
  return value.startsWith('Bearer ') ? value.slice(7).trim() : '';
};

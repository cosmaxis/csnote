import { Note, OtpShareRecord, SharedNotePayload } from '../types';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(base64, 'base64'));
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function generateOtpCode(): string {
  const buf = new Uint32Array(1);
  globalThis.crypto.getRandomValues(buf);
  const num = buf[0] % 1_000_000;
  return String(num).padStart(6, '0');
}

export function generateShareId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  let suffix = '';
  for (let i = 0; i < bytes.length; i++) {
    suffix += alphabet[bytes[i] % alphabet.length];
  }
  return `sh_${suffix}`;
}

const OTP_HASH_PBKDF2_ITERATIONS = 100_000;

export async function hashOtp(otp: string, saltHex: string): Promise<string> {
  const cleanOtp = otp.replace(/\s+/g, '').trim();
  const keyMaterial = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(`lattis-otp-v2:${cleanOtp}`),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const derivedBits = await globalThis.crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: encoder.encode(`lattis-otp-verify-salt:${saltHex}`) as BufferSource,
      iterations: OTP_HASH_PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return bytesToHex(new Uint8Array(derivedBits));
}

async function deriveAesKeyFromOtp(otp: string, saltHex: string): Promise<CryptoKey> {
  const cleanOtp = otp.replace(/\s+/g, '').trim();
  const keyMaterial = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(`lattis-share-key:${cleanOtp}`),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );

  return globalThis.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: hexToBytes(saltHex) as BufferSource,
      iterations: 60000,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function encryptNoteForOtpShare(params: {
  note: Note;
  ownerId: string;
  ownerName: string;
  ttlMs: number;
  nowMs?: number;
  overrideOtp?: string;
}): Promise<{ record: OtpShareRecord; otp: string }> {
  const nowMs = params.nowMs ?? Date.now();
  const otp = params.overrideOtp ?? generateOtpCode();
  const shareId = generateShareId();

  const saltBytes = new Uint8Array(16);
  const ivBytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(saltBytes);
  globalThis.crypto.getRandomValues(ivBytes);

  const saltHex = bytesToHex(saltBytes);
  const ivBase64 = bytesToBase64(ivBytes);
  const otpHash = await hashOtp(otp, saltHex);

  const payload: SharedNotePayload = {
    title: params.note.title || 'Untitled Note',
    content: params.note.content,
    summary: params.note.summary,
    category: params.note.category,
    tags: params.note.tags.slice(0, 10),
    sharedBy: params.ownerName,
    sharedAtMs: nowMs,
  };

  const aesKey = await deriveAesKeyFromOtp(otp, saltHex);
  const ciphertext = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: ivBytes as BufferSource },
    aesKey,
    encoder.encode(JSON.stringify(payload))
  );

  const encryptedPayload = bytesToBase64(new Uint8Array(ciphertext));
  const titleHint = (params.note.title || 'Encrypted Note').slice(0, 120);

  const record: OtpShareRecord = {
    shareId,
    ownerId: params.ownerId,
    ownerName: params.ownerName.slice(0, 120),
    titleHint,
    otpHash,
    saltHex,
    ivBase64,
    encryptedPayload,
    expiresAtMs: nowMs + params.ttlMs,
    createdAtMs: nowMs,
  };

  return { record, otp };
}

export async function decryptOtpShare(
  record: OtpShareRecord,
  candidateOtp: string,
  nowMs: number = Date.now()
): Promise<SharedNotePayload> {
  if (nowMs > record.expiresAtMs) {
    throw new Error('This OTP share link has expired.');
  }

  const cleanOtp = candidateOtp.replace(/\s+/g, '').trim();
  if (!/^\d{6}$/.test(cleanOtp)) {
    throw new Error('Enter a valid 6-digit OTP code.');
  }

  if (record.otpHash) {
    const candidateHash = await hashOtp(cleanOtp, record.saltHex);
    if (!timingSafeEqualString(candidateHash, record.otpHash)) {
      throw new Error('Invalid 6-digit OTP code. Please verify with the sender.');
    }
  }

  try {
    const aesKey = await deriveAesKeyFromOtp(cleanOtp, record.saltHex);
    const ivBytes = base64ToBytes(record.ivBase64);
    const cipherBytes = base64ToBytes(record.encryptedPayload);

    const plaintextBuffer = await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: ivBytes as BufferSource },
      aesKey,
      cipherBytes as BufferSource
    );

    const parsed = JSON.parse(decoder.decode(plaintextBuffer)) as SharedNotePayload;
    return parsed;
  } catch {
    throw new Error('Invalid 6-digit OTP code. Please verify with the sender.');
  }
}

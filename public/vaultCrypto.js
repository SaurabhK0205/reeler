/* global TextEncoder, TextDecoder, crypto */
(function initReelerCrypto(globalScope) {
  'use strict';

  const KDF_ALGORITHM = 'PBKDF2-SHA256';
  const CIPHER_ALGORITHM = 'AES-GCM';
  const ENVELOPE_VERSION = 1;
  const DEFAULT_PBKDF2_ITERATIONS = 210000;
  const SALT_BYTE_LENGTH = 16;
  const IV_BYTE_LENGTH = 12;

  let inMemoryPin = null;
  let sessionSaltBase64 = null;
  let cryptoSessionGen = 0;
  /** @type {Map<string, CryptoKey>} */
  const derivedKeyCache = new Map();

  function isSupported() {
    return Boolean(
      globalScope &&
      globalScope.crypto &&
      globalScope.crypto.subtle &&
      typeof globalScope.TextEncoder === 'function' &&
      typeof globalScope.TextDecoder === 'function'
    );
  }

  function bytesToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return globalScope.btoa(binary);
  }

  function base64ToBytes(base64) {
    const binary = globalScope.atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  async function deriveAesGcmKey(pin, saltBase64, iterations, expectedGen) {
    const cacheKey = `${iterations}:${saltBase64}`;
    const cached = derivedKeyCache.get(cacheKey);
    if (cached) return cached;

    const encoder = new globalScope.TextEncoder();
    const keyMaterial = await globalScope.crypto.subtle.importKey(
      'raw',
      encoder.encode(pin),
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );

    if (expectedGen !== cryptoSessionGen || !inMemoryPin) {
      throw new Error('CRYPTO_LOCKED');
    }

    const saltBytes = base64ToBytes(saltBase64);
    const derivedKey = await globalScope.crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations,
        hash: 'SHA-256',
      },
      keyMaterial,
      { name: CIPHER_ALGORITHM, length: 256 },
      false,
      ['encrypt', 'decrypt']
    );

    if (expectedGen !== cryptoSessionGen || !inMemoryPin) {
      throw new Error('CRYPTO_LOCKED');
    }

    derivedKeyCache.set(cacheKey, derivedKey);
    return derivedKey;
  }

  function unlockWithPin(pin) {
    const normalized = typeof pin === 'string' ? pin.trim() : '';
    if (!normalized) {
      throw new Error('PIN_REQUIRED');
    }
    if (inMemoryPin !== normalized) {
      cryptoSessionGen += 1;
      derivedKeyCache.clear();
      sessionSaltBase64 = null;
    }
    inMemoryPin = normalized;
  }

  function lock() {
    cryptoSessionGen += 1;
    inMemoryPin = null;
    sessionSaltBase64 = null;
    derivedKeyCache.clear();
  }

  function isUnlocked() {
    return Boolean(inMemoryPin);
  }

  async function encryptNote(payload) {
    if (!isSupported()) {
      throw new Error('WEB_CRYPTO_UNSUPPORTED');
    }
    if (!inMemoryPin) {
      throw new Error('CRYPTO_LOCKED');
    }

    const expectedGen = cryptoSessionGen;
    const pinSnapshot = inMemoryPin;

    if (!sessionSaltBase64) {
      const saltBytes = new Uint8Array(SALT_BYTE_LENGTH);
      globalScope.crypto.getRandomValues(saltBytes);
      sessionSaltBase64 = bytesToBase64(saltBytes);
    }
    const saltSnapshot = sessionSaltBase64;

    const ivBytes = new Uint8Array(IV_BYTE_LENGTH);
    globalScope.crypto.getRandomValues(ivBytes);
    const ivBase64 = bytesToBase64(ivBytes);

    const key = await deriveAesGcmKey(pinSnapshot, saltSnapshot, DEFAULT_PBKDF2_ITERATIONS, expectedGen);
    if (expectedGen !== cryptoSessionGen || !inMemoryPin) {
      throw new Error('CRYPTO_LOCKED');
    }
    const encoder = new globalScope.TextEncoder();
    const plaintextObj = {
      note: typeof payload?.note === 'string' ? payload.note : '',
      tags: Array.isArray(payload?.tags)
        ? payload.tags.map((t) => String(t).trim()).filter(Boolean)
        : [],
      updatedAt: new Date().toISOString(),
    };
    const plaintextBytes = encoder.encode(JSON.stringify(plaintextObj));

    const cipherBuffer = await globalScope.crypto.subtle.encrypt(
      { name: CIPHER_ALGORITHM, iv: ivBytes },
      key,
      plaintextBytes
    );
    if (expectedGen !== cryptoSessionGen || !inMemoryPin) {
      throw new Error('CRYPTO_LOCKED');
    }

    return JSON.stringify({
      v: ENVELOPE_VERSION,
      alg: CIPHER_ALGORITHM,
      kdf: KDF_ALGORITHM,
      iter: DEFAULT_PBKDF2_ITERATIONS,
      salt: saltSnapshot,
      iv: ivBase64,
      ct: bytesToBase64(new Uint8Array(cipherBuffer)),
    });
  }

  async function decryptNote(envelopeJson) {
    if (!isSupported()) {
      throw new Error('WEB_CRYPTO_UNSUPPORTED');
    }
    if (!inMemoryPin) {
      throw new Error('CRYPTO_LOCKED');
    }
    const expectedGen = cryptoSessionGen;
    const pinSnapshot = inMemoryPin;
    if (typeof envelopeJson !== 'string' || !envelopeJson.trim()) {
      return null;
    }

    let envelope;
    try {
      envelope = JSON.parse(envelopeJson);
    } catch {
      throw new Error('INVALID_ENVELOPE');
    }

    if (
      !envelope ||
      envelope.v !== ENVELOPE_VERSION ||
      envelope.alg !== CIPHER_ALGORITHM ||
      envelope.kdf !== KDF_ALGORITHM ||
      typeof envelope.salt !== 'string' ||
      typeof envelope.iv !== 'string' ||
      typeof envelope.ct !== 'string'
    ) {
      throw new Error('INVALID_ENVELOPE');
    }

    const iter = Number(envelope.iter);
    if (!Number.isInteger(iter) || iter < 100000 || iter > 1000000) {
      throw new Error('INVALID_ENVELOPE');
    }

    const key = await deriveAesGcmKey(pinSnapshot, envelope.salt, iter, expectedGen);
    if (expectedGen !== cryptoSessionGen || !inMemoryPin) {
      throw new Error('CRYPTO_LOCKED');
    }
    const ivBytes = base64ToBytes(envelope.iv);
    const ctBytes = base64ToBytes(envelope.ct);

    let plainBuffer;
    try {
      plainBuffer = await globalScope.crypto.subtle.decrypt(
        { name: CIPHER_ALGORITHM, iv: ivBytes },
        key,
        ctBytes
      );
    } catch {
      throw new Error('DECRYPT_FAILED');
    }
    if (expectedGen !== cryptoSessionGen || !inMemoryPin) {
      throw new Error('CRYPTO_LOCKED');
    }

    const decoder = new globalScope.TextDecoder();
    const parsed = JSON.parse(decoder.decode(new Uint8Array(plainBuffer)));
    return {
      note: typeof parsed?.note === 'string' ? parsed.note : '',
      tags: Array.isArray(parsed?.tags) ? parsed.tags.map((t) => String(t)) : [],
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
    };
  }

  globalScope.ReelerCrypto = {
    isSupported,
    isUnlocked,
    unlockWithPin,
    lock,
    encryptNote,
    decryptNote,
  };
})(typeof window !== 'undefined' ? window : globalThis);

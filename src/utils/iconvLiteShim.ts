import { Transform } from 'node:stream';

function normalizeEncoding(encoding: string): BufferEncoding {
  const lower = String(encoding || 'utf8').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (lower === 'utf8' || lower === 'utf-8') return 'utf8';
  if (lower === 'ascii' || lower === 'usascii') return 'ascii';
  if (lower === 'latin1' || lower === 'iso88591' || lower === 'binary') return 'latin1';
  if (lower === 'utf16le' || lower === 'ucs2') return 'utf16le';
  return 'utf8';
}

export function encodingExists(encoding: string): boolean {
  const lower = String(encoding || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return ['utf8', 'ascii', 'usascii', 'latin1', 'iso88591', 'binary', 'utf16le', 'ucs2'].includes(lower);
}

export function decode(buf: Buffer, encoding = 'utf8'): string {
  return Buffer.from(buf).toString(normalizeEncoding(encoding));
}

export function encode(str: string, encoding = 'utf8'): Buffer {
  return Buffer.from(str, normalizeEncoding(encoding));
}

export function getDecoder(encoding = 'utf8'): Transform {
  const enc = normalizeEncoding(encoding);
  const decoder = new Transform({
    decodeStrings: true,
    encoding: 'utf8',
    transform(chunk, _chunkEnc, callback) {
      try {
        const text = Buffer.isBuffer(chunk) ? chunk.toString(enc) : Buffer.from(chunk).toString(enc);
        callback(null, text);
      } catch (err) {
        callback(err as Error);
      }
    },
  });
  return decoder;
}

export default {
  encodingExists,
  decode,
  encode,
  getDecoder,
};

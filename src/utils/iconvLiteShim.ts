import { StringDecoder } from 'node:string_decoder';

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

export function decode(buf: Buffer | Uint8Array, encoding = 'utf8'): string {
  const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  const str = buffer.toString(normalizeEncoding(encoding));
  return str.charCodeAt(0) === 0xfeff ? str.slice(1) : str;
}

export function encode(str: string, encoding = 'utf8'): Buffer {
  return Buffer.from(str, normalizeEncoding(encoding));
}

export interface SyncStreamDecoder {
  write(chunk: Buffer | Uint8Array): string;
  end(): string;
}

/**
 * Implements the synchronous incremental decoder contract expected by `raw-body` / `body-parser`.
 */
export function getDecoder(encoding = 'utf8'): SyncStreamDecoder {
  const decoder = new StringDecoder(normalizeEncoding(encoding));
  let awaitingLeadingChar = true;
  const stripLeadingBomOnce = (text: string): string => {
    if (!awaitingLeadingChar || text.length === 0) return text;
    awaitingLeadingChar = false;
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  };
  return {
    write(chunk: Buffer | Uint8Array): string {
      return stripLeadingBomOnce(decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    },
    end(): string {
      return stripLeadingBomOnce(decoder.end());
    },
  };
}

export default {
  encodingExists,
  decode,
  encode,
  getDecoder,
};

/** Элемент RLP: байты, целое или список. Целое кодируется без ведущих нулей. */
export type RlpItem = Uint8Array | bigint | RlpItem[];

/** Разобранный RLP: байты или список. Целое при разборе — это байты без ведущих нулей. */
export type RlpValue = Uint8Array | RlpValue[];

/** RLP из жёлтой книги. Им собирается сырая Ethereum-транзакция. */
export function encodeRlp(item: RlpItem): Uint8Array {
  if (typeof item === 'bigint') return encodeBytes(minimalBigint(item));
  if (item instanceof Uint8Array) return encodeBytes(item);
  return encodeList(item);
}

function encodeBytes(bytes: Uint8Array): Uint8Array {
  if (bytes.length === 1 && bytes[0] < 0x80) return Uint8Array.from(bytes);
  return withLength(0x80, bytes);
}

function encodeList(items: RlpItem[]): Uint8Array {
  return withLength(0xc0, concat(items.map((item) => encodeRlp(item))));
}

function withLength(offset: number, payload: Uint8Array): Uint8Array {
  if (payload.length <= 55) {
    const out = new Uint8Array(1 + payload.length);
    out[0] = offset + payload.length;
    out.set(payload, 1);
    return out;
  }
  const length = minimalBigint(BigInt(payload.length));
  if (length.length > 8) throw new Error('RLP payload is too long');
  const out = new Uint8Array(1 + length.length + payload.length);
  out[0] = offset + 55 + length.length;
  out.set(length, 1);
  out.set(payload, 1 + length.length);
  return out;
}

function minimalBigint(value: bigint): Uint8Array {
  if (value < 0n) throw new Error('RLP integer is negative');
  if (value === 0n) return new Uint8Array();
  const hex = value.toString(16);
  return Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, 'hex');
}

/** Один RLP-объект на весь буфер. Лишние байты — ошибка. */
export function decodeRlp(bytes: Uint8Array): RlpValue {
  const decoded = readRlp(bytes, 0);
  if (decoded.end !== bytes.length) throw new Error('RLP has trailing bytes');
  return decoded.value;
}

function readRlp(bytes: Uint8Array, start: number): { value: RlpValue; end: number } {
  const prefix = bytes[start];
  if (prefix === undefined) throw new Error('RLP is truncated');
  if (prefix < 0x80) return { value: bytes.subarray(start, start + 1), end: start + 1 };
  if (prefix <= 0xb7) {
    const length = prefix - 0x80;
    return bytesOf(bytes, start + 1, length);
  }
  if (prefix <= 0xbf) {
    const lengthOfLength = prefix - 0xb7;
    const length = readSize(bytes, start + 1, lengthOfLength);
    return bytesOf(bytes, start + 1 + lengthOfLength, length);
  }
  if (prefix <= 0xf7) {
    const length = prefix - 0xc0;
    return listOf(bytes, start + 1, length);
  }
  const lengthOfLength = prefix - 0xf7;
  const length = readSize(bytes, start + 1, lengthOfLength);
  return listOf(bytes, start + 1 + lengthOfLength, length);
}

function bytesOf(
  bytes: Uint8Array,
  start: number,
  length: number,
): { value: Uint8Array; end: number } {
  const end = start + length;
  if (end > bytes.length) throw new Error('RLP is truncated');
  return { value: bytes.subarray(start, end), end };
}

function listOf(
  bytes: Uint8Array,
  start: number,
  length: number,
): { value: RlpValue[]; end: number } {
  const end = start + length;
  if (end > bytes.length) throw new Error('RLP is truncated');
  const items: RlpValue[] = [];
  let cursor = start;
  while (cursor < end) {
    const item = readRlp(bytes, cursor);
    if (item.end > end) throw new Error('RLP list overflows');
    items.push(item.value);
    cursor = item.end;
  }
  return { value: items, end };
}

function readSize(bytes: Uint8Array, offset: number, length: number): number {
  if (length === 0 || bytes[offset] === 0) throw new Error('RLP length is not canonical');
  let size = 0;
  for (let i = 0; i < length; i += 1) {
    const byte = bytes[offset + i];
    if (byte === undefined) throw new Error('RLP is truncated');
    size = size * 256 + byte;
  }
  if (size < 56) throw new Error('RLP length is not canonical');
  return size;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

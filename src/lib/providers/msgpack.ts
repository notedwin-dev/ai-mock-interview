/**
 * Minimal MessagePack codec for Fish Audio's WebSocket TTS/ASR frames.
 *
 * Fish documents `application/msgpack` frames, so a JSON string is not
 * accepted. No MessagePack package is installed; only the small map/array/
 * string/integer/bool/nil/bin/float forms the provider uses are supported. An
 * unsupported or truncated frame throws so a partial decode can never be read
 * as a successful response.
 *
 * Shared by the capability probe and the runtime streaming TTS adapter so both
 * speak the exact same wire.
 */

export function encodeMsgpack(value: string | Record<string, unknown>): Uint8Array {
  const bytes: number[] = [];
  const encode = (item: unknown): void => {
    if (typeof item === "string") {
      const utf8 = Buffer.from(item, "utf8");
      if (utf8.length < 32) bytes.push(0xa0 | utf8.length);
      else if (utf8.length < 256) bytes.push(0xd9, utf8.length);
      else bytes.push(0xda, (utf8.length >> 8) & 0xff, utf8.length & 0xff);
      for (const byte of utf8) bytes.push(byte);
    } else if (item instanceof Uint8Array) {
      if (item.length < 256) {
        bytes.push(0xc4, item.length);
      } else if (item.length <= 0xffff) {
        bytes.push(0xc5, (item.length >> 8) & 0xff, item.length & 0xff);
      } else if (item.length <= 0xffffffff) {
        bytes.push(
          0xc6,
          (item.length >>> 24) & 0xff,
          (item.length >>> 16) & 0xff,
          (item.length >>> 8) & 0xff,
          item.length & 0xff,
        );
      } else {
        throw new Error("Binary frame too large for the minimal codec.");
      }
      for (const byte of item) bytes.push(byte);
    } else if (Array.isArray(item)) {
      if (item.length < 16) {
        bytes.push(0x90 | item.length);
      } else if (item.length <= 0xffff) {
        bytes.push(0xdc, (item.length >> 8) & 0xff, item.length & 0xff);
      } else {
        bytes.push(
          0xdd,
          (item.length >>> 24) & 0xff,
          (item.length >>> 16) & 0xff,
          (item.length >>> 8) & 0xff,
          item.length & 0xff,
        );
      }
      for (const child of item) encode(child);
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const entries = Object.entries(item);
      // fixmap is enough for these tiny frames (<16 keys).
      bytes.push(0x80 | entries.length);
      for (const [key, child] of entries) {
        encode(key);
        encode(child);
      }
    } else if (typeof item === "number" && Number.isInteger(item) && item >= 0) {
      if (item < 128) bytes.push(item); // positive fixint
      else if (item <= 0xffff) bytes.push(0xcd, (item >> 8) & 0xff, item & 0xff); // uint16
      else bytes.push(0xce, (item >>> 24) & 0xff, (item >>> 16) & 0xff, (item >>> 8) & 0xff, item & 0xff); // uint32
    } else if (typeof item === "boolean") {
      bytes.push(item ? 0xc3 : 0xc2); // true / false
    } else if (item === null) {
      bytes.push(0xc0); // nil
    } else {
      throw new Error("Unsupported MessagePack frame value.");
    }
  };
  encode(value);
  return new Uint8Array(bytes);
}

export function decodeMsgpack(bytes: Uint8Array): Record<string, unknown> | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;

  function need(count: number): void {
    if (offset + count > bytes.byteLength) throw new Error("Truncated MessagePack frame.");
  }

  function readUnsigned(count: number): number {
    need(count);
    let value = 0;
    for (let i = 0; i < count; i += 1) value = value * 256 + bytes[offset + i]!;
    offset += count;
    return value;
  }

  function readSigned(count: number): number {
    const value = readUnsigned(count);
    const bits = count * 8;
    return value >= 2 ** (bits - 1) ? value - 2 ** bits : value;
  }

  function readString(length: number): string {
    need(length);
    const value = new TextDecoder().decode(bytes.subarray(offset, offset + length));
    offset += length;
    return value;
  }

  function readBin(length: number): Uint8Array {
    need(length);
    const value = bytes.subarray(offset, offset + length);
    offset += length;
    return value;
  }

  function decode(depth: number): unknown {
    if (depth > 32) throw new Error("MessagePack frame nesting too deep.");
    need(1);
    const code = bytes[offset++]!;
    if (code <= 0x7f) return code; // positive fixint
    if (code >= 0xe0) return code - 0x100; // negative fixint
    if (code >= 0x80 && code <= 0x8f) {
      const map: Record<string, unknown> = {};
      for (let i = 0; i < (code & 0x0f); i += 1) {
        map[String(decode(depth + 1))] = decode(depth + 1);
      }
      return map;
    }
    if (code >= 0x90 && code <= 0x9f) {
      const list: unknown[] = [];
      for (let i = 0; i < (code & 0x0f); i += 1) list.push(decode(depth + 1));
      return list;
    }
    if (code >= 0xa0 && code <= 0xbf) return readString(code & 0x1f); // fixstr
    switch (code) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: return readBin(readUnsigned(1));
      case 0xc5: return readBin(readUnsigned(2));
      case 0xc6: return readBin(readUnsigned(4));
      case 0xca: {
        need(4);
        const value = view.getFloat32(offset, false);
        offset += 4;
        return value;
      }
      case 0xcb: {
        need(8);
        const value = view.getFloat64(offset, false);
        offset += 8;
        return value;
      }
      case 0xcc: return readUnsigned(1);
      case 0xcd: return readUnsigned(2);
      case 0xce: return readUnsigned(4);
      case 0xcf: return readUnsigned(8);
      case 0xd0: return readSigned(1);
      case 0xd1: return readSigned(2);
      case 0xd2: return readSigned(4);
      case 0xd3: return readSigned(8);
      case 0xd9: return readString(readUnsigned(1));
      case 0xda: return readString(readUnsigned(2));
      case 0xdb: return readString(readUnsigned(4));
      case 0xdc:
      case 0xdd: {
        const count = readUnsigned(code === 0xdc ? 2 : 4);
        const list: unknown[] = [];
        for (let i = 0; i < count; i += 1) list.push(decode(depth + 1));
        return list;
      }
      case 0xde:
      case 0xdf: {
        const count = readUnsigned(code === 0xde ? 2 : 4);
        const map: Record<string, unknown> = {};
        for (let i = 0; i < count; i += 1) {
          map[String(decode(depth + 1))] = decode(depth + 1);
        }
        return map;
      }
      default:
        throw new Error("Unsupported MessagePack frame type.");
    }
  }

  const decoded = decode(0);
  return decoded && typeof decoded === "object" && !Array.isArray(decoded)
    ? (decoded as Record<string, unknown>)
    : null;
}

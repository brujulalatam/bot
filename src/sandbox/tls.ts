const HANDSHAKE = 0x16;
const CLIENT_HELLO = 0x01;
const SERVER_NAME = 0x0000;
const ENCRYPTED_CLIENT_HELLO = 0xfe0d;

/**
 * The host a TLS client asks for in its first message (SNI). `incomplete` until the whole message is in;
 * null when it is not one, names no host, or hides the real name (encrypted client hello).
 */
export function requestedHost(data: Buffer): string | null | 'incomplete' {
  if (data.length < 5) return data.length > 0 && data[0] !== HANDSHAKE ? null : 'incomplete';
  if (data[0] !== HANDSHAKE) return null;
  const end = 5 + data.readUInt16BE(3);
  if (data.length < end) return 'incomplete';
  try {
    const hello = data.subarray(5, end);
    if (hello[0] !== CLIENT_HELLO) return null;
    // Type (1), length (3), version (2) and random (32), then three lists: session id, ciphers, compression.
    let at = 38;
    at += 1 + hello.readUInt8(at);
    at += 2 + hello.readUInt16BE(at);
    at += 1 + hello.readUInt8(at);
    const last = at + 2 + hello.readUInt16BE(at);
    at += 2;
    // A hello split over several records reads past this one: refused by the bounds checks.
    if (last > hello.length) return null;
    let host: string | null = null;
    while (at < last) {
      const type = hello.readUInt16BE(at);
      const size = hello.readUInt16BE(at + 2);
      if (type === ENCRYPTED_CLIENT_HELLO) return null;
      if (type === SERVER_NAME) {
        const length = hello.readUInt16BE(at + 7);
        // One name, of the only type there is, and nothing after it.
        if (host !== null || hello[at + 6] !== 0 || length + 5 !== size) return null;
        host = hello.toString('latin1', at + 9, at + 9 + length).toLowerCase();
      }
      at += 4 + size;
    }
    return host;
  } catch {
    return null;
  }
}

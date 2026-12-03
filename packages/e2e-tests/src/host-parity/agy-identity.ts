export function capturedSessionId(cascadeId: string): string {
  // FNV-1a 64-bit, interpreted as a signed decimal int64 on the wire.
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(cascadeId)) {
    hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return String(hash < 0x8000000000000000n ? hash : hash - 0x10000000000000000n)
}

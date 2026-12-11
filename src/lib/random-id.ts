// src/lib/random-id.ts
/** 128 random bits in hex, for idempotency keys (not secrets): React Native has no crypto.randomUUID. */
export function randomId(): string {
  let id = '';
  for (let i = 0; i < 4; i++) id += Math.floor(Math.random() * 0x1_0000_0000).toString(16).padStart(8, '0');
  return id;
}

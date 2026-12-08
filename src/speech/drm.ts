// Sec-MS-GEC v2 DRM token for the Edge read-aloud speech service.
// Ported from the reference implementation (edge-tts drm.py) and validated
// byte-for-byte against reference vectors for fixed timestamps.
// The obfuscated SHA-256 rounds there are arithmetically identical to a plain
// sequential SHA-256 round loop over a custom constant table, so this port
// uses the plain loop. Multiplications that can exceed 2^53 use BigInt.

const SHA256_INITIAL = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
]
const SHA256_STATE = [
  0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a, 0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2
]
const SHA256_SCHEDULE = [
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba, 0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6,
  0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33, 0xd258b060, 0x72766564
]
const SHA256_ROUND_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]
const SHA256_ADJUSTMENT = 0xc9dc06a7
const SHA256_BLOCK_CONSTANTS = [
  ...SHA256_ROUND_CONSTANTS.slice(0, 14),
  SHA256_ADJUSTMENT,
  ...SHA256_ROUND_CONSTANTS.slice(15)
]
const SIGMA0_ADJUSTMENT = 0x059c0b80
const SIGMA1_ADJUSTMENT = 0x000b92c0

const CS64_COEFFICIENTS = [
  [0xe82e91b1, 0xb32700d0], [0x44de24c6, 0x88dff51d], [0x3beb65bc, 0x29514038],
  [0xc89c5933, 0xb328cbdf], [0x8d1ec211, 0xd405b4d5], [0x314ef5d5, 0x26e55f3c],
  [0xe92491b1, 0x607801c6], [0xf0a5b9d5, 0x82b2c1fb], [0x06064cf3, 0xfa51a3da],
  [0xda79fa60, 0x207cc464], [0xbed20560, 0x3c3c74f3], [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1], [0xcb49e3c6, 0xc5626167]
]
const CS64_FACTOR = 0x82893933
const CS64_ADJUSTMENT0 = 0xf2f90b1a
const CS64_ADJUSTMENT1 = 0x0b1a0000

const WIN_EPOCH = 11644473600
export const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
/** Chromium version announced to the service; paired with the "2-" token version. */
export const SEC_MS_GEC_VERSION = '2-143.0.3650.75'

const u32 = (n: bigint | number) => Number(BigInt.asUintN(32, typeof n === 'bigint' ? n : BigInt(Math.floor(n))))
const mul32 = (a: number, b: number) => u32(BigInt(a >>> 0) * BigInt(b >>> 0))
const rol16 = (v: number) => u32((BigInt(v >>> 0) << 16n) | (BigInt(v >>> 0) >> 16n))
const rotr = (x: number, n: number) => ((x >>> n) | (x << (32 - n))) >>> 0

// Message-schedule sigmas. The reference leaves rotations unmasked and masks the
// final sum; masking each rotation first is equivalent modulo 2^32.
const sigma0 = (v: number) => (rotr(v, 7) ^ rotr(v, 18) ^ (v >>> 3)) >>> 0
const sigma1 = (v: number) => (rotr(v, 17) ^ rotr(v, 19) ^ (v >>> 10)) >>> 0

function wordsLe4Even(data: Buffer): number[] {
  const pad = (4 - (data.length % 4)) % 4
  const words: number[] = []
  for (let i = 0; i < data.length + pad; i += 4) {
    words.push(
      ((data[i] ?? 0) | ((data[i + 1] ?? 0) << 8) | ((data[i + 2] ?? 0) << 16) | ((data[i + 3] ?? 0) << 24)) >>> 0
    )
  }
  if (words.length % 2) words.push(0)
  return words
}

function expandSchedule(words: number[], firstWord: number): void {
  for (let i = firstWord; i < 64; i++) {
    words[i] = (sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]) >>> 0
  }
}

function sha256Rounds(state: number[], words: number[], firstRound: number): number[] {
  let [a, b, c, d, e, f, g, h] = state
  const constants = firstRound === 14 ? SHA256_BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS
  for (let i = firstRound; i < 64; i++) {
    const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + constants[i] + words[i]) >>> 0
    const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0
    h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0
  }
  return [a, b, c, d, e, f, g, h]
}

function sha256Init(head: Buffer): number[] {
  const words: number[] = new Array(14).fill(0)
  words.push(
    ((head[0] << 16) | (head[1] << 8) | head[2]) >>> 0,
    ((head[3] << 24) | (head[4] << 16) | (head[5] << 8) | head[6]) >>> 0
  )
  for (let i = 16; i < 30; i++) {
    let value = SHA256_SCHEDULE[i - 16]
    if (i - 2 >= 14) value += i === 16 ? (sigma1(words[i - 2]) ^ SIGMA1_ADJUSTMENT) : sigma1(words[i - 2])
    if (i - 7 >= 14) value += words[i - 7]
    if (i - 15 >= 14) value += i === 29 ? (sigma0(words[i - 15]) ^ SIGMA0_ADJUSTMENT) : sigma0(words[i - 15])
    words.push(value >>> 0)
  }
  words.push(
    (sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] + SHA256_ADJUSTMENT - SHA256_ROUND_CONSTANTS[14]) >>> 0
  )
  expandSchedule(words, 31)
  const working = sha256Rounds(SHA256_STATE, words, 14)
  return SHA256_INITIAL.map((v, i) => (v + working[i]) >>> 0)
}

function sha256Digest(data: Buffer): Buffer {
  const length = 57 + data.length
  const zeroPad = (((55 - length) % 64) + 64) % 64
  const lenBuf = Buffer.alloc(8)
  lenBuf.writeBigUInt64BE(BigInt(length) * 8n)
  const padded = Buffer.concat([data.subarray(7), Buffer.from([0x80]), Buffer.alloc(zeroPad), lenBuf])
  let state = sha256Init(data.subarray(0, 7))
  for (let off = 0; off < padded.length; off += 64) {
    const words: number[] = []
    for (let i = 0; i < 64; i += 4) words.push(padded.readUInt32BE(off + i))
    expandSchedule(words, 16)
    const working = sha256Rounds(state, words, 0)
    state = state.map((v, i) => (v + working[i]) >>> 0)
  }
  const out = Buffer.alloc(32)
  state.forEach((v, i) => out.writeUInt32BE(v >>> 0, i * 4))
  return out
}

function cs64Digest(data: Buffer, digest: Buffer): [number, number] {
  const keyA = digest.readUInt32LE(0) | 1
  const keyB = digest.readUInt32LE(4) | 1
  const factorA = mul32(keyA, CS64_FACTOR)
  const factorB = mul32(keyB, CS64_FACTOR)
  const terms = CS64_COEFFICIENTS.map(([coef], i) => mul32(coef, i % 2 === 0 ? factorA : factorB))
  const offsets = CS64_COEFFICIENTS.map(([, off]) => off)
  const words = wordsLe4Even(Buffer.concat([Buffer.from([0]), data]))
  for (let i = 0; i < words.length; i++) {
    let term = mul32(words[i], i % 2 === 0 ? keyA : keyB)
    let offset = mul32(rol16(words[i]), i % 2 === 0 ? 0xef0569fb : 0xc31713db)
    if (i === 0) {
      term = u32(BigInt(term) + BigInt(CS64_ADJUSTMENT0) * BigInt(factorA))
      offset = u32(BigInt(offset) + BigInt(CS64_ADJUSTMENT1))
    }
    terms.push(term)
    offsets.push(offset)
  }
  let swapAcc = 0
  let swapLast = 0
  let state = 0
  let acc = 0
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i]
    const y = terms[i + 1]
    const q1 = mul32(rol16((offsets[i] + x) >>> 0), 0x76f50f34)
    swapAcc = (swapAcc + mul32(rol16(q1), 0xc3efea97) + q1) >>> 0
    const q2 = mul32(rol16((offsets[i + 1] + y) >>> 0), 0x1881ce3c)
    swapLast = (mul32(rol16(q2), 0x35bd1ec9) + q2) >>> 0
    swapAcc = (swapAcc + swapLast) >>> 0

    state = u32(BigInt(state >>> 0) * BigInt(keyA) + BigInt(x))
    state = mul32(rol16(state), 0xcf98b111)
    state = mul32(rol16(state), 0x87085b9f)
    state = mul32(rol16(state), 0x12ceb96d)
    state = mul32(rol16(state), 0x257e1d83)
    acc = (acc + state) >>> 0
    let t = u32(BigInt(state >>> 0) * BigInt(keyB) + BigInt(y))
    t = mul32(rol16(t), 0xa27416f5)
    t = mul32(rol16(t), 0xd38396ff)
    state = mul32(rol16(mul32(rol16(t), 0x7c932b89)), 0xbfa49f69)
    acc = (acc + state) >>> 0
  }
  return [(swapLast ^ state) >>> 0, (swapAcc ^ acc) >>> 0]
}

/**
 * Generates the v2 Sec-MS-GEC token for `unixTimestamp` (seconds; default now).
 * The token is derived from Windows file time rounded down to 5 minutes,
 * salted with the trusted client token, hashed twice (CS64 + SHA256).
 */
export function generateSecMsGecV2(unixTimestamp?: number): string {
  let ticks = unixTimestamp ?? Date.now() / 1000
  ticks += WIN_EPOCH
  ticks -= ticks % 300
  ticks *= 1e9 / 100
  const salt = Buffer.from(`${Math.round(ticks)}${TRUSTED_CLIENT_TOKEN}`, 'ascii')
  const digest = sha256Digest(salt)
  const [a, b] = cs64Digest(salt, digest)
  // struct.pack('<II'): both words little-endian.
  const cs64 = Buffer.from([
    a & 255, (a >>> 8) & 255, (a >>> 16) & 255, (a >>> 24) & 255,
    b & 255, (b >>> 8) & 255, (b >>> 16) & 255, (b >>> 24) & 255
  ]).toString('hex').toUpperCase()
  return `${cs64}-${digest.toString('hex').toUpperCase()}`
}

// Cache-name rules: audio files must never be reused across rates/voices.
import { assert, describe, test } from 'orca/testing'
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_EDGE_VOICE, EdgeSynthesizer, edgeCacheName } from './edge'

describe('edgeCacheName', () => {
  test('same text+voice+rate is stable', () => {
    assert.equal(edgeCacheName('甲', 'v', 1), edgeCacheName('甲', 'v', 1))
  })

  test('different rates produce different files', () => {
    assert.notEqual(edgeCacheName('甲', 'v', 1), edgeCacheName('甲', 'v', 1.5))
    assert.notEqual(edgeCacheName('甲', 'v', 1.5), edgeCacheName('甲', 'v', 1.75))
  })

  test('different voices produce different files', () => {
    assert.notEqual(edgeCacheName('甲', 'zh-CN-XiaoxiaoNeural', 1), edgeCacheName('甲', 'zh-CN-YunxiNeural', 1))
  })

  test('name carries the rate marker for log verifiability', () => {
    assert.match(edgeCacheName('甲', 'v', 1.5), /-r1\.5\.mp3$/)
  })
})

const opts = { voice: '', rate: 1.75 }

function stubSynth(requestAudio: (text: string) => Promise<Buffer>): EdgeSynthesizer {
  const synth = new EdgeSynthesizer()
  Object.defineProperty(synth, 'requestAudio', { value: requestAudio })
  return synth
}

test('prefetch and playback share one synthesis across invalidation', async () => {
  let calls = 0
  let release!: (audio: Buffer) => void
  const audio = new Promise<Buffer>((resolve) => { release = resolve })
  let started!: () => void
  const ready = new Promise<void>((resolve) => { started = resolve })
  const synth = stubSynth(() => {
    calls += 1
    started()
    return audio
  })
  try {
    const prefetch = synth.prepare('重复句', opts)
    await ready
    const first = synth.synthesize('重复句', opts)
    synth.invalidate()
    const next = synth.synthesize('重复句', { ...opts, voice: DEFAULT_EDGE_VOICE })
    assert.equal(first, next)
    release(Buffer.from('audio'))
    await prefetch
    const file = await next
    assert.equal((await fs.promises.readFile(file)).toString(), 'audio')
    assert.equal(calls, 1)
  } finally {
    release(Buffer.from('audio'))
    await synth.dispose()
  }
})

test('a locked MP3 is reused after invalidation and never overwritten after eviction', async () => {
  const synth = stubSynth(async (text) => Buffer.from(text))
  const writeFile = fs.promises.writeFile
  try {
    const file = await synth.synthesize('重复句', opts)
    let lockedWrites = 0
    fs.promises.writeFile = async (target, ...args) => {
      if (target === file) {
        lockedWrites += 1
        throw Object.assign(new Error('MCI still owns the file'), { code: 'EBUSY' })
      }
      await writeFile(target, ...args)
    }
    synth.invalidate()
    assert.equal(await synth.synthesize('重复句', opts), file)
    for (let i = 0; i < 100; i++) await synth.synthesize(`句子 ${i}`, opts)
    const replacement = await synth.synthesize('重复句', opts)
    assert.notEqual(replacement, file)
    assert.equal(lockedWrites, 0)
    assert.deepEqual(await fs.promises.readFile(replacement), await fs.promises.readFile(file))
  } finally {
    fs.promises.writeFile = writeFile
    await synth.dispose()
  }
})

for (const code of ['EBUSY', 'EPERM']) {
  test(`invalidation and deferred cleanup tolerate ${code}`, async () => {
    const synth = stubSynth(async () => Buffer.from('audio'))
    const rm = fs.promises.rm
    let hostExited = false
    let exitHost!: () => void
    const hostExit = new Promise<void>((resolve) => { exitHost = resolve })
    let dir: string | undefined
    let attempts = 0
    let exitedAtCleanup = false
    let retries = 0
    try {
      const file = await synth.synthesize('句子', opts)
      dir = path.dirname(file)
      fs.promises.rm = async (target, options) => {
        if (target !== dir) return rm(target, options)
        attempts += 1
        exitedAtCleanup = hostExited
        retries = options?.maxRetries ?? 0
        throw Object.assign(new Error('file still locked'), { code })
      }
      synth.invalidate()
      assert.equal(await synth.synthesize('句子', opts), file)
      assert.equal(attempts, 0)
      const disposed = synth.dispose(hostExit)
      await assert.rejects(synth.synthesize('卸载后的请求', opts), /已释放/)
      assert.equal(attempts, 0)
      hostExited = true
      exitHost()
      await disposed
      assert.equal(attempts, 1)
      assert.equal(exitedAtCleanup, true)
      assert.equal(retries > 0, true)
      assert.equal(fs.existsSync(file), true)
    } finally {
      fs.promises.rm = rm
      exitHost()
      await synth.dispose()
      if (dir) await rm(dir, { recursive: true, force: true })
    }
  })
}

test('disposal removes the cache before a late network response and prevents its write', async () => {
  let release!: (audio: Buffer) => void
  const audio = new Promise<Buffer>((resolve) => { release = resolve })
  let started!: () => void
  const ready = new Promise<void>((resolve) => { started = resolve })
  const synth = stubSynth(async (text) => {
    if (text === '缓存句') return Buffer.from('audio')
    started()
    return audio
  })
  try {
    const cached = await synth.synthesize('缓存句', opts)
    const late = synth.synthesize('延迟句', opts)
    const rejected = assert.rejects(late, /已释放/)
    await ready
    await synth.dispose()
    assert.equal(fs.existsSync(path.dirname(cached)), false)
    release(Buffer.from('late audio'))
    await rejected
  } finally {
    release(Buffer.from('late audio'))
    await synth.dispose()
  }
})

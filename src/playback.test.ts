// Unit tests for the playback state machine with a controllable fake speaker.
import { assert, describe, test } from 'orca/testing'
import { PlaybackController, type Speaker, type PlaybackSnapshot } from './playback'

/** Speaker whose sentences complete only when the test releases them. */
function manualSpeaker(): Speaker & {
  resolveNext: (outcome: 'done' | 'interrupted') => void
  spoken: string[]
  rates: number[]
} {
  const spoken: string[] = []
  const rates: number[] = []
  let pending: { resolve: (o: 'done' | 'interrupted') => void } | null = null
  return {
    spoken,
    rates,
    speak(text, opts) {
      spoken.push(text)
      rates.push(opts.rate)
      return new Promise((resolve) => {
        pending = { resolve }
      })
    },
    stop() {
      // Mark any pending speak as interrupted, mirroring a killed OS process.
      pending?.resolve('interrupted')
      pending = null
    },
    resolveNext(outcome) {
      const p = pending
      pending = null
      p?.resolve(outcome)
    }
  }
}

function collect(): { updates: PlaybackSnapshot[]; errors: string[] } {
  const updates: PlaybackSnapshot[] = []
  const errors: string[] = []
  return { updates, errors }
}

const sents = (texts: string[]) => texts.map((t) => ({ kind: 'text' as const, text: t }))

describe('sequential playback', () => {
  test('plays sentences in order and finishes to idle', async () => {
    const sp = manualSpeaker()
    const log = collect()
    const c = new PlaybackController({ speaker: sp, onUpdate: (s) => log.updates.push({ ...s }), onError: (e) => log.errors.push(e) })
    c.start(sents(['甲', '乙', '丙']))
    assert.deepEqual(c.snapshot, { status: 'playing', index: 0, total: 3 })
    sp.resolveNext('done')
    await Promise.resolve()
    sp.resolveNext('done')
    await Promise.resolve()
    sp.resolveNext('done')
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(c.snapshot, { status: 'idle', index: 0, total: 3 })
    assert.deepEqual(sp.spoken, ['甲', '乙', '丙'])
    const last = log.updates[log.updates.length - 1]
    assert.deepEqual(last, { status: 'idle', index: 0, total: 3 })
  })

  test('code items are skipped without speaking', async () => {
    const sp = manualSpeaker()
    const c = new PlaybackController({ speaker: sp, onUpdate: () => {}, onError: () => {} })
    c.start([
      { kind: 'code', text: '' },
      { kind: 'text', text: '正文' },
      { kind: 'code', text: '', info: '2 行' },
      { kind: 'text', text: '结尾' }
    ])
    await Promise.resolve()
    assert.deepEqual(c.snapshot, { status: 'playing', index: 1, total: 4 })
    sp.resolveNext('done')
    await Promise.resolve()
    await Promise.resolve()
    assert.deepEqual(c.snapshot, { status: 'playing', index: 3, total: 4 })
    assert.deepEqual(sp.spoken, ['正文', '结尾'])
    c.dispose()
  })
})

describe('pause / resume / stop', () => {
  test('pause interrupts and stays at the current sentence; resume replays it', async () => {
    const sp = manualSpeaker()
    const c = new PlaybackController({ speaker: sp, onUpdate: () => {}, onError: () => {} })
    c.start(sents(['一', '二', '三']))
    sp.resolveNext('done')
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(c.snapshot.index, 1)
    c.pause()
    assert.deepEqual(c.snapshot, { status: 'paused', index: 1, total: 3 })
    c.resume()
    assert.deepEqual(c.snapshot, { status: 'playing', index: 1, total: 3 })
    sp.resolveNext('done')
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(c.snapshot.index, 2)
    // Sentence 三 has already been requested once the second '二' finished.
    assert.deepEqual(sp.spoken, ['一', '二', '二', '三'])
    c.dispose()
  })

  test('stop returns to idle and clears the index', async () => {
    const sp = manualSpeaker()
    const c = new PlaybackController({ speaker: sp, onUpdate: () => {}, onError: () => {} })
    c.start(sents(['一', '二']))
    c.stop()
    assert.deepEqual(c.snapshot, { status: 'idle', index: 0, total: 2 })
    c.dispose()
  })

  test('pause/stop on idle is a no-op', () => {
    const sp = manualSpeaker()
    const c = new PlaybackController({ speaker: sp, onUpdate: () => {}, onError: () => {} })
    c.pause()
    c.resume()
    c.stop()
    assert.deepEqual(c.snapshot, { status: 'idle', index: 0, total: 0 })
  })
})

describe('jump / interrupt', () => {
  test('late completion from old run does not clear the new run stop handle', async () => {
    const pending: Array<(outcome: 'done' | 'interrupted') => void> = []
    let stops = 0
    const speaker: Speaker = {
      speak: () => new Promise((resolve) => pending.push(resolve)),
      stop: () => { stops += 1 }
    }
    const c = new PlaybackController({ speaker, onUpdate: () => {}, onError: () => {} })
    c.start(sents(['一', '二']))
    c.jump(1)
    pending[0]('interrupted')
    await Promise.resolve()
    c.stop()
    assert.equal(stops, 2)
    pending[1]('interrupted')
  })
  test('clicking another sentence interrupts the current one and starts there', async () => {
    const sp = manualSpeaker()
    const c = new PlaybackController({ speaker: sp, onUpdate: () => {}, onError: () => {} })
    c.start(sents(['一', '二', '三']))
    assert.equal(c.snapshot.index, 0)
    c.jump(2)
    assert.deepEqual(c.snapshot, { status: 'playing', index: 2, total: 3 })
    sp.resolveNext('done')
    await Promise.resolve()
    assert.deepEqual(c.snapshot, { status: 'idle', index: 0, total: 3 })
    // 一 was requested before the jump interrupted it; 三 played fully.
    assert.deepEqual(sp.spoken, ['一', '三'])
    c.dispose()
  })

  test('jump while paused starts playing from that sentence', () => {
    const sp = manualSpeaker()
    const c = new PlaybackController({ speaker: sp, onUpdate: () => {}, onError: () => {} })
    c.start(sents(['一', '二', '三']))
    c.pause()
    c.jump(1)
    assert.deepEqual(c.snapshot, { status: 'playing', index: 1, total: 3 })
    c.dispose()
  })

  test('jump clamps out-of-range indices', () => {
    const sp = manualSpeaker()
    const c = new PlaybackController({ speaker: sp, onUpdate: () => {}, onError: () => {} })
    c.start(sents(['一', '二']))
    c.jump(99)
    assert.equal(c.snapshot.index, 1)
    c.jump(-5)
    assert.equal(c.snapshot.index, 0)
    c.dispose()
  })
})

describe('rate changes', () => {
  test('restarting the current sentence applies the new rate immediately', async () => {
    const sp = manualSpeaker()
    const c = new PlaybackController({ speaker: sp, onUpdate: () => {}, onError: () => {} })
    c.start(sents(['一', '二']))
    c.setRate(1.5)
    // The initial request used rate 1; the restart re-requested 一 at 1.5.
    assert.deepEqual(sp.rates, [1, 1.5])
    assert.deepEqual(c.snapshot, { status: 'playing', index: 0, total: 2 })
    sp.resolveNext('done')
    await Promise.resolve()
    await Promise.resolve()
    assert.deepEqual(sp.rates, [1, 1.5, 1.5])
    assert.equal(c.snapshot.index, 1)
    c.dispose()
  })

  test('while paused the rate applies on resume', async () => {
    const sp = manualSpeaker()
    const c = new PlaybackController({ speaker: sp, onUpdate: () => {}, onError: () => {} })
    c.start(sents(['一', '二']))
    c.pause()
    c.setRate(1.25)
    c.resume()
    assert.deepEqual(sp.rates, [1, 1.25])
    c.dispose()
  })
})

describe('errors', () => {
  test('speaker failure surfaces an error and resets to idle', async () => {
    const failing: Speaker = {
      speak: () => Promise.reject(new Error('引擎不可用')),
      stop: () => {}
    }
    const log = collect()
    const c = new PlaybackController({ speaker: failing, onUpdate: () => {}, onError: (e) => log.errors.push(e) })
    c.start(sents(['一']))
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(log.errors, ['引擎不可用'])
    assert.deepEqual(c.snapshot, { status: 'idle', index: 0, total: 1 })
  })

  test('empty content stays idle', () => {
    const sp = manualSpeaker()
    const c = new PlaybackController({ speaker: sp, onUpdate: () => {}, onError: () => {} })
    c.start([])
    assert.deepEqual(c.snapshot, { status: 'idle', index: 0, total: 0 })
    assert.deepEqual(sp.spoken, [])
    c.dispose()
  })
})

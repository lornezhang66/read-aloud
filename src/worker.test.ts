// Worker tests over a mock host with engine "fake" (no OS processes involved).
import { assert, afterEach, describe, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { createEdgeSpeaker, createSystemSpeaker, FakeSpeakerWrapper, type EngineSpeaker } from './speech/index'

// Runtime-read by worker.ts; tests may flip these per case.
process.env.READ_ALOUD_POLL_MS = '0'
process.env.READ_ALOUD_ENGINE = 'fake'

const SAMPLE = '第一句话，包含 **加粗**。第二句话！\n```js\nconst a = 1;\n```\n第三句话。'

/** Lets the fake speaker (5ms per sentence) finish. */
async function settle(ms = 60): Promise<void> {
  await new Promise((r) => setTimeout(r, ms))
}

function makeHost(extra: Record<string, unknown> = {}) {
  return mockHost({
    settings: { autoReadOnCopy: false, ...extra },
    storage: {}
  })
}

// Every booted worker is deactivated after each test (even on failure) so a
// clipboard-poll interval can never keep the test process alive.
let liveWorker: { deactivate(): Promise<void> } | null = null
afterEach(async () => {
  if (liveWorker) {
    const w = liveWorker
    liveWorker = null
    try {
      await w.deactivate()
    } catch {
      // already stopped
    }
  }
})

async function boot(host = makeHost()) {
  const worker = await mountWorker(main, { host })
  liveWorker = worker
  return { worker, host }
}

describe('state and requests', () => {
  test('starts idle and empty', async () => {
    const { worker } = await boot()
    const answer = await worker.request('state.get')
    assert.equal(answer.state.status, 'idle')
    assert.equal(answer.state.total, 0)
    assert.equal(answer.state.engine, 'fake')
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('text.play cleans, splits and plays through the fake speaker', async () => {
    const { worker } = await boot()
    const answer = await worker.request('text.play', { text: SAMPLE })
    assert.equal(answer.state.status, 'playing')
    assert.equal(answer.state.total, 4) // 3 sentences + 1 code placeholder
    await settle()
    const done = await worker.request('state.get')
    assert.equal(done.state.status, 'idle')
    assert.equal(done.state.sentences[2].kind, 'code')
    assert.equal(done.state.sentences[0].text.includes('加粗'), true)
    assert.equal(done.state.sentences[0].text.includes('**'), false)
    assert.equal(done.state.engineActive, 'fake')
    const playingPosts = worker.posts.filter(
      (p) => p.event === 'state.changed' && (p.payload as { state: { status: string } }).state.status === 'playing'
    )
    assert.equal(playingPosts.length > 0, true)
    const last = worker.posts[worker.posts.length - 1].payload as { state: { status: string; index: number } }
    assert.equal(last.state.status, 'idle')
    await worker.deactivate()
  })

  test('restores the last text from storage on restart', async () => {
    const host = makeHost()
    const { worker } = await boot(host)
    await worker.request('text.play', { text: SAMPLE })
    await settle()
    await worker.deactivate()
    liveWorker = null
    const worker2 = await mountWorker(main, { host })
    const answer = await worker2.request('state.get')
    assert.equal(answer.state.total, 4)
    assert.equal(answer.state.status, 'idle')
    await worker2.deactivate()
  })
})

describe('playback controls', () => {
  test('toggle from idle replays stored content; stop resets', async () => {
    const { worker } = await boot()
    await worker.request('text.play', { text: SAMPLE })
    await settle()
    const toggled = await worker.request('playback.toggle')
    assert.equal(toggled.state.status, 'playing')
    const stopped = await worker.request('playback.stop')
    assert.equal(stopped.state.status, 'idle')
    assert.equal(stopped.state.index, 0)
    await worker.deactivate()
  })

  test('pause while playing holds the position', async () => {
    const { worker } = await boot()
    await worker.request('text.play', { text: SAMPLE })
    const paused = await worker.request('playback.pause')
    assert.equal(paused.state.status, 'paused')
    assert.equal(paused.state.index, 0)
    const resumed = await worker.request('playback.resume')
    assert.equal(resumed.state.status, 'playing')
    await settle()
    await worker.deactivate()
  })

  test('playback.start jumps to the requested sentence', async () => {
    const { worker } = await boot()
    await worker.request('text.play', { text: SAMPLE })
    // Index 1 is the second text sentence; the code placeholder sits at index 2.
    const answer = await worker.request('playback.start', { index: 1 })
    assert.equal(answer.state.status, 'playing')
    assert.equal(answer.state.index, 1)
    // Jumping onto a code placeholder advances to the next text sentence.
    const ontoCode = await worker.request('playback.start', { index: 2 })
    assert.equal(ontoCode.state.index, 3)
    await settle()
    await worker.deactivate()
  })

  test('status bar mirrors playback state', async () => {
    const { worker, host } = await boot()
    await worker.request('text.play', { text: SAMPLE })
    await worker.request('playback.start', { index: 1 })
    await settle()
    // callsOf yields the recorded calls themselves ({ method, params }).
    const updates = host
      .callsOf('statusBar.update')
      .map((c) => (typeof c === 'object' && c !== null && 'params' in c ? (c as { params: { text: string; icon: string } }).params : (c as { text: string; icon: string })))
    assert.equal(updates.length > 0, true)
    assert.equal(updates.some((u) => u.text === '朗读中 2/4' && u.icon === 'pause'), true)
    await worker.request('playback.stop')
    await settle()
    const updates2 = host
      .callsOf('statusBar.update')
      .map((c) => (typeof c === 'object' && c !== null && 'params' in c ? (c as { params: { text: string } }).params : (c as { text: string })))
    assert.equal(updates2[updates2.length - 1].text, '待机')
    await worker.deactivate()
  })
})

describe('settings', () => {
  test('settings.update persists and applies live', async () => {
    const { worker, host } = await boot()
    await worker.request('settings.update', { patch: { rate: 1.5, autoReadOnCopy: false, engine: 'system' } })
    const data = host.data()
    assert.equal(data.settings.rate, 1.5)
    assert.equal(data.settings.autoReadOnCopy, false)
    const answer = await worker.request('state.get')
    assert.equal(answer.state.rate, 1.5)
    assert.equal(answer.state.autoReadOnCopy, false)
    assert.equal(answer.state.engine, 'system')
    await worker.deactivate()
  })

  test('changing skipCodeBlocks re-splits the stored text', async () => {
    const { worker } = await boot()
    await worker.request('text.play', { text: SAMPLE })
    await settle()
    const before = await worker.request('state.get')
    assert.equal(before.state.sentences.filter((s) => s.kind === 'code').length, 1)
    await worker.request('settings.update', { patch: { skipCodeBlocks: false } })
    const after = await worker.request('state.get')
    // The code block is now read as spoken text instead of a placeholder.
    assert.equal(after.state.sentences.some((s) => s.kind === 'code'), false)
    assert.equal(
      after.state.sentences.some((s) => s.kind === 'text' && s.text.includes('const a = 1')),
      true
    )
    await worker.deactivate()
  })
})

describe('clipboard auto-read', () => {
  test('an in-flight clipboard read cannot replace a manual playback', async () => {
    process.env.READ_ALOUD_POLL_MS = '25'
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    main.ReadAloudPlugin.clipboardOverride = async () => {
      await gate
      return '旧剪贴板文本，与手动朗读的内容不同。'
    }
    try {
      const { worker } = await boot(makeHost({ autoReadOnCopy: true }))
      await worker.request('state.get')
      await worker.request('text.play', { text: '手动请求的朗读内容，需要保持。' })
      release()
      await settle(120)
      const answer = await worker.request('state.get')
      assert.equal(answer.state.sentences[0].text.includes('手动请求'), true)
      assert.equal(worker.logs.some((l) => l.includes('检测到新剪贴板')), false)
      await worker.deactivate()
    } finally {
      process.env.READ_ALOUD_POLL_MS = '0'
      main.ReadAloudPlugin.clipboardOverride = null
    }
  })
  test('new clipboard text under the fake engine starts playback', async () => {
    process.env.READ_ALOUD_POLL_MS = '25'
    try {
      // Gate the clipboard read so the first poll records an empty baseline
      // deterministically before the "copy" happens.
      let clip = ''
      let release: (() => void) | undefined
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      main.ReadAloudPlugin.clipboardOverride = async () => {
        await gate
        return clip
      }
      const host = makeHost({ autoReadOnCopy: true })
      const { worker } = await boot(host)
      await worker.request('state.get') // init finished; first poll is waiting at the gate
      release?.()
      await settle(80) // baseline recorded
      clip = '剪贴板里的新内容，需要朗读。'
      await settle(300) // next tick picks it up and plays (fake speaker finishes fast)
      const answer = await worker.request('state.get')
      assert.equal(answer.state.total, 1)
      assert.equal(answer.state.sentences[0].text.includes('剪贴板里的新内容'), true)
      assert.equal(answer.state.status, 'idle')
      // The same text again must not restart playback.
      await settle(150)
      assert.equal((await worker.request('state.get')).state.status, 'idle')
      await worker.deactivate()
    } finally {
      process.env.READ_ALOUD_POLL_MS = '0'
      main.ReadAloudPlugin.clipboardOverride = null
    }
  })

  test('clipboard.play with empty clipboard reports an error', async () => {
    main.ReadAloudPlugin.clipboardOverride = async () => '   '
    try {
      const { worker } = await boot()
      const answer = await worker.request('clipboard.play')
      assert.equal(answer.state.error, '剪贴板没有可朗读的文本')
      assert.equal(answer.textLength, 0)
      await worker.deactivate()
    } finally {
      main.ReadAloudPlugin.clipboardOverride = null
    }
  })
})

describe('auto fallback', () => {
  test('Edge failure downgrades to system speech and speaks the sentence', async () => {
    process.env.READ_ALOUD_ENGINE = 'auto'
    const originalEdge = main.ReadAloudPlugin.edgeFactory
    const originalSystem = main.ReadAloudPlugin.systemFactory
    let edgeBuilds = 0
    const failingEdge: EngineSpeaker = {
      id: 'edge',
      label: 'edge (failing)',
      speak: () => Promise.reject(new Error('模拟：等待音频帧超时')),
      stop: () => {},
      dispose: () => {}
    }
    main.ReadAloudPlugin.edgeFactory = async () => {
      edgeBuilds += 1
      return failingEdge
    }
    main.ReadAloudPlugin.systemFactory = async () => new FakeSpeakerWrapper()
    try {
      const { worker } = await boot()
      const answer = await worker.request('text.play', { text: SAMPLE })
      assert.equal(answer.state.status, 'playing')
      await settle()
      const done = await worker.request('state.get')
      // The failing sentence was re-spoken by the system engine and playback finished.
      assert.equal(done.state.status, 'idle')
      assert.equal(done.state.engineActive, 'fake')
      assert.equal(done.state.notice?.includes('已自动切换到系统离线语音'), true)
      // The fallback decision is sticky: Edge is built once and never re-tried,
      // so all remaining sentences play through the system engine.
      assert.equal(edgeBuilds, 1)
      const edgeAttempts = worker.logs.filter((l) => l.includes('自动降级到系统离线语音'))
      assert.equal(edgeAttempts.length, 1)
      // Worker diagnostics are visible for `orca plugin logs`.
      assert.equal(worker.logs.some((l) => l.includes('[read-aloud]')), true)
      await worker.deactivate()
    } finally {
      process.env.READ_ALOUD_ENGINE = 'fake'
      main.ReadAloudPlugin.edgeFactory = originalEdge
      main.ReadAloudPlugin.systemFactory = originalSystem
    }
  })

  test('explicit edge engine surfaces the error without fallback', async () => {
    process.env.READ_ALOUD_ENGINE = 'edge'
    const originalEdge = main.ReadAloudPlugin.edgeFactory
    main.ReadAloudPlugin.edgeFactory = async () =>
      Promise.resolve({
        id: 'edge',
        label: 'edge (failing)',
        speak: () => Promise.reject(new Error('模拟：连接超时')),
        stop: () => {},
        dispose: () => {}
      } as EngineSpeaker)
    try {
      const { worker } = await boot()
      await worker.request('text.play', { text: SAMPLE })
      await settle()
      const done = await worker.request('state.get')
      assert.equal(done.state.error?.includes('模拟：连接超时'), true)
      assert.equal(done.state.notice, null)
      assert.equal(done.state.engineActive, 'edge')
      await worker.deactivate()
    } finally {
      process.env.READ_ALOUD_ENGINE = 'fake'
      main.ReadAloudPlugin.edgeFactory = originalEdge
    }
  })
})

describe('prefetch pipeline and rate', () => {
  test('lookahead prepares upcoming sentences at current settings', async () => {
    process.env.READ_ALOUD_ENGINE = 'auto'
    const originalEdge = main.ReadAloudPlugin.edgeFactory
    const prepared: Array<{ text: string; rate: number }> = []
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    main.ReadAloudPlugin.edgeFactory = async () =>
      Promise.resolve({
        id: 'edge',
        label: 'edge (test)',
        speak: () => gate.then(() => 'done' as const),
        prepare: (text: string, opts: { rate: number }) => {
          prepared.push({ text, rate: opts.rate })
          return Promise.resolve()
        },
        invalidate: () => {},
        stop: () => {},
        dispose: () => {}
      } as EngineSpeaker)
    try {
      const { worker } = await boot()
      await worker.request('text.play', { text: '甲。乙。丙。丁。' })
      await settle(40)
      // Playing sentence 甲: lookahead (cap 2 concurrent) prepared 乙/丙 at rate 1.
      assert.equal(prepared.length >= 2, true)
      assert.equal(prepared[0].text, '乙。')
      assert.equal(prepared[0].rate, 1)
      await worker.deactivate()
    } finally {
      process.env.READ_ALOUD_ENGINE = 'fake'
      main.ReadAloudPlugin.edgeFactory = originalEdge
      release?.()
    }
  })

  test('rate change invalidates prefetch and re-speaks the sentence at the new rate', async () => {
    process.env.READ_ALOUD_ENGINE = 'auto'
    const originalEdge = main.ReadAloudPlugin.edgeFactory
    const speakCalls: Array<{ text: string; rate: number }> = []
    const prepared: Array<{ text: string; rate: number }> = []
    let invalidateCount = 0
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    main.ReadAloudPlugin.edgeFactory = async () =>
      Promise.resolve({
        id: 'edge',
        label: 'edge (test)',
        speak: (text: string, opts: { rate: number }) => {
          speakCalls.push({ text, rate: opts.rate })
          return gate.then(() => 'done' as const)
        },
        prepare: (text: string, opts: { rate: number }) => {
          prepared.push({ text, rate: opts.rate })
          return Promise.resolve()
        },
        invalidate: () => {
          invalidateCount += 1
        },
        stop: () => {},
        dispose: () => {}
      } as EngineSpeaker)
    try {
      const { worker } = await boot()
      await worker.request('text.play', { text: '甲。乙。' })
      await settle(40)
      await worker.request('settings.update', { patch: { rate: 1.5 } })
      assert.equal(invalidateCount >= 1, true)
      await settle(40)
      // The restarted current sentence speaks at the new rate...
      const restart = speakCalls.filter((c) => c.text === '甲。' && c.rate === 1.5)
      assert.equal(restart.length > 0, true)
      // ...and the prefetch queue re-targets with the new rate (never the old one).
      assert.equal(prepared.some((p) => p.rate === 1.5 && p.text === '乙。'), true)
      await worker.deactivate()
    } finally {
      process.env.READ_ALOUD_ENGINE = 'fake'
      main.ReadAloudPlugin.edgeFactory = originalEdge
      release?.()
    }
  })
})

describe('commands', () => {
  test('read-aloud commands respond', async () => {
    const { worker } = await boot()
    await worker.request('text.play', { text: SAMPLE })
    await settle()
    // toggle from idle replays the stored content
    const toggled = (await worker.command('read-aloud.togglePlayPause')) as string
    assert.equal(toggled.startsWith('朗读中'), true)
    const paused = (await worker.command('read-aloud.togglePlayPause')) as string
    assert.equal(paused.startsWith('已暂停'), true)
    const stopped = (await worker.command('read-aloud.stop')) as string
    assert.equal(stopped, '已停止朗读')
    await worker.deactivate()
  })
})

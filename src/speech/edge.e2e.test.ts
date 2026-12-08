// Real-network Edge-TTS end-to-end: 3-sentence chained playback with prefetch,
// inter-sentence gap budget, and audible rate verification. Runs only when
// READ_ALOUD_E2E=1 so ordinary `orca plugin test` never touches network/audio:
//   READ_ALOUD_E2E=1 orca plugin test .
import { assert, test } from 'orca/testing'
import fs from 'node:fs'
import { createEdgeSpeaker, type EngineSpeaker } from '../speech/index'
import { EdgeSynthesizer } from '../speech/edge'

interface LogEvent {
  t: number
  msg: string
}

test('真实网络连播 3 句：预取消除句间等待，倍速实际生效', async () => {
  if (process.env.READ_ALOUD_E2E !== '1') {
    // Skipped by default; run with READ_ALOUD_E2E=1 for the live check.
    return
  }
  const events: LogEvent[] = []
  const log = (msg: string) => {
    events.push({ t: Date.now(), msg })
    console.log('[edge]', msg)
  }
  const speaker = (await createEdgeSpeaker(log)) as EngineSpeaker & {
    prepare: (text: string, opts: { rate: number; voice: string }) => Promise<void>
  }
  // The public service occasionally flakes; production falls back to offline
  // TTS on failure, so the E2E retries a few times before declaring failure.
  const retrySpeak = async (text: string, opts: { rate: number; voice: string }) => {
    let lastError: unknown
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        return await speaker.speak(text, opts)
      } catch (err) {
        lastError = err
        console.log(`[edge] 第 ${attempt} 次尝试失败：${err instanceof Error ? err.message : String(err)}`)
        await new Promise((r) => setTimeout(r, 1000))
      }
    }
    throw lastError
  }
  try {
    const texts = ['第一句话，用于连播测试。', '第二句话紧跟其后。', '第三句话收尾。']
    const opts = { rate: 1.5, voice: '' }

    // Sentence 1: cold synthesis + resident player warm-up; 2 and 3 prefetch
    // concurrently so they are ready when sentence 1 finishes.
    const p1 = retrySpeak(texts[0], opts)
    void speaker.prepare(texts[1], opts)
    void speaker.prepare(texts[2], opts)
    assert.equal(await p1, 'done')

    // Sentence 2: served from the prefetched cache; the switch must be fast.
    assert.equal(await retrySpeak(texts[1], opts), 'done')
    assert.equal(await retrySpeak(texts[2], opts), 'done')

    // Pair up play starts with the preceding done in strict event order.
    const starts = events.filter((e) => e.msg.includes('开始播放合成音频')).map((e) => e.t)
    const dones = events.filter((e) => e.msg.includes('播放结束：done')).map((e) => e.t)
    const gap1 = starts[1] - dones[0]
    const gap2 = starts[2] - dones[1]
    console.log('句间间隔 1->2:', gap1, 'ms; 2->3:', gap2, 'ms')
    assert.equal(gap1 < 150, true, `句间间隔过长: ${gap1}ms`)
    assert.equal(gap2 < 150, true, `句间间隔过长: ${gap2}ms`)

    // Rate 1.75 must actually be spoken through the service (prosody +75%).
    assert.equal(await retrySpeak(texts[0], { rate: 1.75, voice: '' }), 'done')
    assert.equal(events.some((e) => e.msg.includes("rate=1.75 -> prosody rate='+75%'")), true)
  } finally {
    speaker.dispose()
  }
})

test('同一文本不同倍速：合成时长随倍速明显缩短', async () => {
  if (process.env.READ_ALOUD_E2E !== '1') return
  const logs: string[] = []
  const synth = new EdgeSynthesizer((m) => {
    logs.push(m)
    console.log('[edge]', m)
  })
  try {
    const text = '这是一段用于验证倍速实际生效的中文测试文本，需要足够长以便听出差异。'
    const f10 = await synth.synthesize(text, { voice: '', rate: 1 })
    const f15 = await synth.synthesize(text, { voice: '', rate: 1.5 })
    const s10 = fs.statSync(f10).size
    const s15 = fs.statSync(f15).size
    // 48kbps CBR mp3: byte size is proportional to duration.
    const d10 = (s10 * 8) / 48000
    const d15 = (s15 * 8) / 48000
    console.log(`duration rate=1.0: ${d10.toFixed(2)}s (${s10}B), rate=1.5: ${d15.toFixed(2)}s (${s15}B)`)
    assert.equal(s15 < s10 * 0.8, true, `1.5x 音频未明显缩短: ${s15}B vs ${s10}B`)
    assert.equal(logs.some((l) => l.includes("prosody rate='+50%'")), true)
  } finally {
    synth.dispose()
  }
})

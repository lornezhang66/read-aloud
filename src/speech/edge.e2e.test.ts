// Real-network Edge-TTS end-to-end: 10-sentence chained playback with prefetch,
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

test('真实网络连播 10 句：无意外中断、低句间延迟、1.75 倍速', async () => {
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
    const texts = Array.from({ length: 10 }, (_, i) =>
      `这是连续朗读测试的第${i + 1}句，内容足够完整，能够检查语音合成预取、句间切换和播放状态是否稳定。`
    )
    texts[1] = texts[0]
    const opts = { rate: 1.75, voice: '' }
    for (let i = 0; i < texts.length; i++) {
      if (i === 1) speaker.invalidate?.()
      for (let k = i + 1; k <= Math.min(i + 3, texts.length - 1); k++) {
        void speaker.prepare(texts[k], opts)
      }
      assert.equal(await retrySpeak(texts[i], opts), 'done', `第 ${i + 1} 句未正常结束`)
    }

    const starts = events.filter((e) => e.msg.includes('开始播放合成音频'))
    const dones = events.filter((e) => e.msg.includes('播放结束：done')).map((e) => e.t)
    assert.equal(starts.length, 10)
    assert.equal(starts[1].msg, starts[0].msg, '连续重复句应复用上一句的 MP3 路径')
    assert.equal(dones.length, 10)
    assert.equal(events.filter((e) => e.msg.includes('播放结束：interrupted')).length, 0)
    const gaps = starts.slice(1).map((start, i) => start.t - dones[i])
    console.log('句间切换耗时:', gaps.join(', '), 'ms')
    assert.equal(gaps.every((gap) => gap < 300), true, `句间切换延迟偏高: ${gaps.join(', ')}ms`)
    assert.equal(events.some((e) => e.msg.includes("rate=1.75 -> prosody rate='+75%'")), true)
  } finally {
    await speaker.dispose()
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
    await synth.dispose()
  }
})

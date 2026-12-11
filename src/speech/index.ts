// Speaker facade: builds the platform-appropriate speaker for an engine setting,
// with voice lists. The worker holds selection/fallback policy.

import type { Speaker } from '../playback'
import type { VoiceOption } from '../protocol'
import { EdgeSynthesizer, DEFAULT_EDGE_VOICE } from './edge'
import { SapiSpeaker, WindowsMp3Player } from './windows'
import { SaySpeaker, EspeakSpeaker, SimpleAudioPlayer } from './darwin-linux'
import { FakeSpeaker } from './fake'
import { commandExists } from './procs'

export interface EngineSpeaker extends Speaker {
  /** Short id reported in state, e.g. "edge", "sapi". */
  readonly id: string
  /** Human label for the panel/status text. */
  readonly label: string
  /** Prefetch synthesis (edge only; optional). Resolves when the synth settles. */
  prepare?(text: string, opts: { rate: number; voice: string }): Promise<void>
  /** Invalidates obsolete queued prefetch work (edge only). */
  invalidate?(): void
  /** Aborts in-flight network prefetches but keeps cached files (edge only). */
  cancelPending?(): void
  /** Warms the resident playback host so its cold start overlaps synthesis (edge only). */
  prewarm?(): void
  dispose(): void | Promise<void>
}

const EDGE_VOICE_LABELS: Record<string, string> = {
  'zh-CN-XiaoxiaoNeural': '晓晓（中文女声）',
  'zh-CN-XiaoyiNeural': '晓伊（中文女声）',
  'zh-CN-YunjianNeural': '云健（中文男声）',
  'zh-CN-YunxiNeural': '云希（中文男声）',
  'zh-CN-YunxiaNeural': '云夏（中文童声）',
  'zh-CN-liaoning-XiaobeiNeural': '晓北（东北话）',
  'zh-HK-HiuMaanNeural': '曉曼（粤语女声）',
  'en-US-AriaNeural': 'Aria（英语女声）',
  'en-US-GuyNeural': 'Guy（英语男声）',
  'en-US-EmmaMultilingualNeural': 'Emma（多语种女声）',
  'ja-JP-NanamiNeural': '七海（日语女声）'
}

export { DEFAULT_EDGE_VOICE }
export const EDGE_VOICES: VoiceOption[] = Object.entries(EDGE_VOICE_LABELS).map(([id, label]) => ({ id, label }))

/** Display label for an Edge voice id ("" = default voice). */
export function edgeVoiceLabel(voice: string): string {
  const id = voice || DEFAULT_EDGE_VOICE
  return EDGE_VOICE_LABELS[id] ?? id
}

export class EdgeSpeaker implements EngineSpeaker {
  readonly id = 'edge'
  readonly label = 'Edge 神经语音（在线）'
  private readonly synth: EdgeSynthesizer
  private readonly player: WindowsMp3Player | SimpleAudioPlayer
  private readonly log: (msg: string) => void
  private generation = 0

  constructor(
    log: (msg: string) => void = () => {},
    synth?: EdgeSynthesizer,
    player?: WindowsMp3Player | SimpleAudioPlayer
  ) {
    this.log = log
    this.synth = synth ?? new EdgeSynthesizer(log)
    this.player = player ?? (process.platform === 'win32' ? new WindowsMp3Player(log) : new SimpleAudioPlayer())
  }

  async speak(text: string, opts: { rate: number; voice: string }): Promise<'done' | 'interrupted'> {
    const generation = ++this.generation
    const file = await this.synth.synthesize(text, { voice: opts.voice || DEFAULT_EDGE_VOICE, rate: opts.rate })
    if (generation !== this.generation) {
      this.log('播放结束：interrupted（合成期间被停止或切句）')
      return 'interrupted'
    }
    this.log(`开始播放合成音频（${file}）`)
    const outcome = await this.player.play(file)
    this.log(`播放结束：${outcome}${outcome === 'interrupted' ? '（播放器中断，查看 MCI job 日志）' : ''}`)
    return outcome
  }

  prepare(text: string, opts: { rate: number; voice: string }): Promise<void> {
    return this.synth.prepare(text, { voice: opts.voice || DEFAULT_EDGE_VOICE, rate: opts.rate })
  }

  invalidate(): void {
    this.synth.invalidate()
  }

  cancelPending(): void {
    this.synth.cancelPending()
  }

  prewarm(): void {
    this.player.prewarm?.()
  }

  stop(): void {
    this.generation += 1
    this.player.stop()
  }

  dispose(): Promise<void> {
    this.generation += 1
    return this.synth.dispose(this.player.dispose())
  }
}

export async function createSystemSpeaker(): Promise<EngineSpeaker | null> {
  switch (process.platform) {
    case 'win32':
      return new SapiSpeakerWrapper()
    case 'darwin':
      return new SaySpeakerWrapper()
    case 'linux': {
      const kind = await EspeakSpeaker.available()
      if (!kind) return null
      return new EspeakSpeakerWrapper(kind)
    }
    default:
      return null
  }
}

class SapiSpeakerWrapper implements EngineSpeaker {
  readonly id = 'sapi'
  readonly label = 'Windows 系统语音（SAPI，离线）'
  private readonly inner = new SapiSpeaker()

  speak(text: string, opts: { rate: number; voice: string }): Promise<'done' | 'interrupted'> {
    return this.inner.speak(text, opts)
  }

  stop(): void {
    this.inner.stop()
  }

  dispose(): void {
    this.inner.dispose()
  }

  static async listVoices(): Promise<VoiceOption[]> {
    const names = await SapiSpeaker.listVoices()
    return names.map((n) => ({ id: n, label: n }))
  }
}

class SaySpeakerWrapper implements EngineSpeaker {
  readonly id = 'say'
  readonly label = 'macOS 语音（say，离线）'
  private readonly inner = new SaySpeaker()

  speak(text: string, opts: { rate: number; voice: string }): Promise<'done' | 'interrupted'> {
    return this.inner.speak(text, opts)
  }

  stop(): void {
    this.inner.stop()
  }

  dispose(): void {
    this.inner.dispose()
  }

  static async listVoices(): Promise<VoiceOption[]> {
    const names = await SaySpeaker.listVoices()
    return names.map((n) => ({ id: n, label: n }))
  }
}

class EspeakSpeakerWrapper implements EngineSpeaker {
  readonly id = 'espeak'
  readonly label = 'Linux 语音（espeak，离线）'
  private readonly inner = new EspeakSpeaker()

  constructor(_kind: string) {
    // kind retained for future per-engine tweaks
  }

  speak(text: string, opts: { rate: number; voice: string }): Promise<'done' | 'interrupted'> {
    return this.inner.speak(text, opts)
  }

  stop(): void {
    this.inner.stop()
  }

  dispose(): void {
    this.inner.dispose()
  }

  static async listVoices(): Promise<VoiceOption[]> {
    const names = await EspeakSpeaker.listVoices()
    return names.map((n) => ({ id: n, label: n }))
  }
}

export class FakeSpeakerWrapper implements EngineSpeaker {
  readonly id = 'fake'
  readonly label = '测试语音（不发声）'
  private readonly inner = new FakeSpeaker()

  speak(text: string, opts: { rate: number; voice: string }): Promise<'done' | 'interrupted'> {
    return this.inner.speak(text, opts)
  }

  prepare(text: string, opts: { rate: number; voice: string }): Promise<void> {
    return Promise.resolve()
  }

  invalidate(): void {}

  cancelPending(): void {}

  prewarm(): void {}

  stop(): void {
    this.inner.stop()
  }

  dispose(): void {
    this.inner.dispose()
  }
}

/** True when the Edge engine can work on this machine (Linux needs an mp3 player). */
export async function edgeEngineAvailable(): Promise<boolean> {
  if (process.platform === 'win32' || process.platform === 'darwin') return true
  if (process.platform !== 'linux') return false
  return (
    (await commandExists('mpv', ['--version'])) ||
    (await commandExists('ffplay', ['-version'])) ||
    (await commandExists('mpg123', ['--version']))
  )
}

export async function createEdgeSpeaker(log: (msg: string) => void = () => {}): Promise<EngineSpeaker> {
  return new EdgeSpeaker(log)
}

/** Voice options for a given engine id ("" voice = engine default). */
export async function listVoicesForEngine(engineActive: string | null): Promise<VoiceOption[]> {
  switch (engineActive) {
    case 'edge':
      return EDGE_VOICES
    case 'sapi':
      return SapiSpeakerWrapper.listVoices()
    case 'say':
      return SaySpeakerWrapper.listVoices()
    case 'espeak':
      return EspeakSpeakerWrapper.listVoices()
    default:
      return []
  }
}

/** Translates a configured engine setting into the speaker to try first. */
export async function resolvePreferredSpeaker(engine: string): Promise<'edge' | 'system' | 'fake' | null> {
  if (engine === 'fake') return 'fake'
  if (engine === 'edge') return 'edge'
  if (engine === 'system') return 'system'
  // auto: prefer edge when it can work on this platform.
  if (await edgeEngineAvailable()) return 'edge'
  return 'system'
}

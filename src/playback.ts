// Playback state machine: sequential sentence playback with pause, resume, stop,
// jump-to-index and rate changes. The speaker is injected, so the whole machine
// is unit-testable without any OS process.

import type { Sentence } from './protocol'

export interface Speaker {
  /** Speaks one sentence; resolves when finished or interrupted by stop(). */
  speak(text: string, opts: { rate: number; voice: string }): Promise<'done' | 'interrupted'>
  /** Interrupts the current speak (audio stops promptly). */
  stop(): void
}

export interface PlaybackSnapshot {
  status: 'idle' | 'playing' | 'paused'
  index: number
  total: number
}

export interface PlaybackDeps {
  speaker: Speaker
  onUpdate: (snapshot: PlaybackSnapshot) => void
  onError: (message: string) => void
  onLog?: (message: string) => void
}

export class PlaybackController {
  private readonly speaker: Speaker
  private readonly deps: PlaybackDeps
  /** Monotonic id of the current run; any bump invalidates the previous loop. */
  private gen = 0
  private mode: PlaybackSnapshot['status'] = 'idle'
  private index = 0
  private sentences: Sentence[] = []
  private rate = 1
  private voice = ''
  /** stop() for the speak call in flight, if any. */
  private active: { stop(): void } | null = null

  constructor(deps: PlaybackDeps) {
    this.deps = deps
    this.speaker = deps.speaker
  }

  get snapshot(): PlaybackSnapshot {
    return { status: this.mode, index: this.index, total: this.sentences.length }
  }

  setVoice(voice: string): void {
    this.voice = voice
  }

  get currentVoice(): string {
    return this.voice
  }

  /** Loads sentences and plays from `fromIndex` (advancing over code items). */
  start(sentences: Sentence[], fromIndex = 0): void {
    this.sentences = sentences
    this.jump(fromIndex, '新文本')
  }

  /** Interrupts whatever runs and starts playback at `index`. */
  jump(index: number, reason = '切句'): void {
    this.gen += 1
    this.interruptActive(reason)
    if (this.sentences.length === 0) {
      this.mode = 'idle'
      this.index = 0
      this.emit()
      return
    }
    const from = Math.min(Math.max(index, 0), this.sentences.length - 1)
    this.mode = 'playing'
    this.index = from
    void this.run(this.gen, from)
  }

  pause(): void {
    if (this.mode !== 'playing') return
    this.gen += 1
    this.interruptActive('暂停')
    this.mode = 'paused'
    this.emit()
  }

  resume(): void {
    if (this.mode !== 'paused' || this.sentences.length === 0) return
    this.jump(this.index)
  }

  stop(): void {
    this.gen += 1
    this.interruptActive('用户停止')
    this.mode = 'idle'
    this.index = 0
    this.emit()
  }

  /**
   * Applies a new rate. While playing, the current sentence restarts with the
   * new rate so the change is audible immediately; otherwise it applies on resume.
   */
  setRate(rate: number): void {
    this.rate = rate
    if (this.mode === 'playing') {
      this.gen += 1
      this.interruptActive('语速变更')
      void this.run(this.gen, this.index)
    }
  }

  get currentRate(): number {
    return this.rate
  }

  /** Cancels everything; pending speak resolves 'interrupted'. */
  dispose(): void {
    this.gen += 1
    this.interruptActive('worker 卸载')
    this.mode = 'idle'
    this.index = 0
    this.sentences = []
  }

  private interruptActive(reason: string): void {
    if (this.active) this.deps.onLog?.(`中断当前句：${reason}（index=${this.index + 1}, run=${this.gen - 1}）`)
    this.active?.stop()
    this.active = null
  }

  private emit(): void {
    this.deps.onUpdate(this.snapshot)
  }

  private async run(gen: number, startIndex: number): Promise<void> {
    let i = startIndex
    while (gen === this.gen) {
      if (i >= this.sentences.length) {
        this.gen += 1
        this.mode = 'idle'
        this.index = 0
        this.emit()
        return
      }
      const sentence = this.sentences[i]
      this.index = i
      this.emit()
      if (sentence.kind === 'code') {
        // Code placeholders are not spoken; highlight briefly advances past them.
        i += 1
        continue
      }
      let outcome: 'done' | 'interrupted'
      const handle = { stop: () => this.speaker.stop() }
      try {
        this.active = handle
        outcome = await this.speaker.speak(sentence.text, { rate: this.rate, voice: this.voice })
      } catch (err) {
        if (gen !== this.gen) return // a newer run already owns the state
        this.active = null
        this.mode = 'idle'
        this.index = 0
        this.deps.onError(err instanceof Error ? err.message : String(err))
        this.emit()
        return
      }
      if (this.active === handle) this.active = null
      if (gen !== this.gen) return // superseded by stop/pause/jump/rate
      if (outcome === 'interrupted') {
        // Interruption without a newer generation: treat as stop.
        this.deps.onLog?.(`非预期 interrupted：index=${i + 1}, run=${gen}`)
        this.mode = 'idle'
        this.index = 0
        this.emit()
        return
      }
      i += 1
    }
  }
}

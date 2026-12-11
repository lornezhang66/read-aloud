// Read Aloud worker: request routing for the panel, palette commands, the
// status bar item, clipboard auto-read polling, and the engine fallback policy.
// Orca starts this file as `main`; a save restarts it and drops in-memory
// state, so preferences live in settings and the last text in storage.

import type { OrcaWorkerApi } from 'orca/worker'
import type { JsonValue } from 'orca'
import { PlaybackController, type Speaker } from './playback'
import { prepareSentences, isPlayable } from './text'
import { readClipboardText } from './clipboard'
import {
  createEdgeSpeaker,
  createSystemSpeaker,
  edgeVoiceLabel,
  listVoicesForEngine,
  resolvePreferredSpeaker,
  FakeSpeakerWrapper,
  type EngineSpeaker
} from './speech/index'
import type { EngineSetting, ReadAloudState, SettingsPatch, Sentence, VoiceOption } from './protocol'

const STORAGE_CONTENT = 'content'
/** Allowed speaking rates, mirrored by the panel and the manifest settings. */
const RATE_STEPS = [1, 1.25, 1.5, 1.75, 2]
/** Prefetch depth: while sentence i plays, i+1..i+3 are synthesized in background. */
const PREFETCH_LOOKAHEAD = 3
/** Max parallel Edge synthesis requests reserved for prefetch. */
const PREFETCH_CONCURRENCY = 2
const TEST_CLIPBOARD_KEY = '__testClipboard'

function normalizeEngine(value: unknown): EngineSetting {
  return ['auto', 'edge', 'system', 'fake'].includes(value as string) ? (value as EngineSetting) : DEFAULTS.engine
}
const SETTING_KEYS = ['engine', 'rate', 'voice', 'autoReadOnCopy', 'skipCodeBlocks'] as const

const DEFAULTS = {
  engine: 'auto' as EngineSetting,
  rate: 1,
  voice: '',
  autoReadOnCopy: true,
  skipCodeBlocks: true
}

/** Poll cadence for the clipboard watch; 0 disables it (tests set 0). */
function pollMs(): number {
  return Math.max(0, Number(process.env.READ_ALOUD_POLL_MS) || 800)
}

interface PersistedContent {
  text: string
  savedAt: number
}

export default function activate(orca: OrcaWorkerApi): void {
  const plugin = new ReadAloudPlugin(orca)
  plugin.activate()
}

export async function deactivate(): Promise<void> {
  const plugin = ReadAloudPlugin.activeInstance
  ReadAloudPlugin.activeInstance = null
  await plugin?.dispose()
}

export class ReadAloudPlugin {
  /** Lets deactivate() reach the instance without module-level mutable exports. */
  static activeInstance: ReadAloudPlugin | null = null
  /** Test hook: when set, readClipboard() returns this instead of the system clipboard. */
  static clipboardOverride: (() => Promise<string>) | null = null
  /** Test seams: speaker factories (tests inject failing/fake engines). */
  static edgeFactory: (log: (msg: string) => void) => Promise<EngineSpeaker> = createEdgeSpeaker
  static systemFactory: () => Promise<EngineSpeaker | null> = createSystemSpeaker
  /** Non-blocking info shown in the panel (e.g. automatic fallback notice). */
  private notice: string | null = null
  /** Prefetch bookkeeping: keys in flight and the last sentence we prefetched around. */
  private activePrefetch = new Set<string>()
  private lastPrefetchIndex = -1

  private readonly orca: OrcaWorkerApi
  private readonly controller: PlaybackController
  private engineSetting: EngineSetting = DEFAULTS.engine
  private rate = DEFAULTS.rate
  private voice = DEFAULTS.voice
  private autoReadOnCopy = DEFAULTS.autoReadOnCopy
  private skipCodeBlocks = DEFAULTS.skipCodeBlocks
  private sentences: Sentence[] = []
  private sourceText = ''
  private error: string | null = null
  private engineActive: string | null = null
  private engineLabel = ''
  /** Lazily created speakers; keys are 'edge' | 'system' | 'fake'. */
  private readonly speakers = new Map<string, EngineSpeaker>()
  private stickyFailure = false
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private lastClipboardSeen: string | null = null
  private clipboardBaselined = false
  private pollBusy = false
  private clipboardEpoch = 0
  private disposed = false
  /** Resolves once init() finished loading settings and stored content. */
  private ready: Promise<void> = Promise.resolve()

  constructor(orca: OrcaWorkerApi) {
    this.orca = orca
    this.controller = new PlaybackController({
      speaker: this.speakerProxy(),
      onUpdate: () => this.pushState(),
      onError: (message) => {
        this.error = message
        this.pushState()
      },
      onLog: (message) => this.log(message)
    })
  }

  /** Everything worth seeing lands in `orca plugin logs local.read-aloud`. */
  private log(msg: string): void {
    try {
      this.orca.log(`[read-aloud] ${msg}`)
    } catch {
      // logging must never break playback
    }
  }

  activate(): void {
    ReadAloudPlugin.activeInstance = this
    this.log(`worker 已启动（platform=${process.platform}，engine=${this.engineSetting}）`)
    this.registerRequests()
    this.registerCommands()
    this.ready = this.init()
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = null
    this.controller.dispose()
    const speakers = [...this.speakers.values()]
    this.speakers.clear()
    await Promise.allSettled([...speakers.map((speaker) => speaker.dispose()), ...this.building.values()])
  }

  // ---------- activation steps ----------

  private registerRequests(): void {
    this.orca.panels.handle('state.get', async () => {
      await this.ready
      return { state: this.state() }
    })
    this.orca.panels.handle('text.play', async ({ text }) => {
      await this.ready
      this.playText(String(text ?? ''), 'manual')
      return { state: this.state() }
    })
    this.orca.panels.handle('clipboard.play', async () => {
      await this.ready
      const text = await this.readClipboard()
      if (!isPlayable(text)) {
        this.error = '剪贴板没有可朗读的文本'
        this.pushState()
        return { state: this.state(), textLength: 0 }
      }
      this.playText(text, 'manual')
      return { state: this.state(), textLength: Array.from(text).length }
    })
    this.orca.panels.handle('playback.toggle', async () => {
      await this.ready
      this.toggle()
      return { state: this.state() }
    })
    this.orca.panels.handle('playback.pause', async () => {
      await this.ready
      this.controller.pause()
      return { state: this.state() }
    })
    this.orca.panels.handle('playback.resume', async () => {
      await this.ready
      this.controller.resume()
      return { state: this.state() }
    })
    this.orca.panels.handle('playback.stop', async () => {
      await this.ready
      this.error = null
      this.controller.stop()
      this.activePrefetch.clear()
      this.lastPrefetchIndex = -1
      this.currentEdgeSpeaker()?.cancelPending?.()
      return { state: this.state() }
    })
    this.orca.panels.handle('playback.start', async ({ index }) => {
      await this.ready
      this.error = null
      this.controller.jump(Number(index) || 0)
      this.lastPrefetchIndex = -1
      return { state: this.state() }
    })
    this.orca.panels.handle('settings.update', async ({ patch }) => {
      await this.ready
      this.applySettings((patch ?? {}) as SettingsPatch)
      return { state: this.state() }
    })
    this.orca.panels.handle('voices.list', async () => {
      await this.ready
      const voices = await this.listVoices()
      return { engineActive: this.engineActive, voices }
    })
  }

  private registerCommands(): void {
    this.orca.commands.register('read-aloud.readClipboard', async () => {
      await this.ready
      const text = await this.readClipboard()
      if (!isPlayable(text)) return '剪贴板没有可朗读的文本'
      this.playText(text, 'manual')
      return `开始朗读剪贴板内容（${this.sentences.length} 句）`
    })
    this.orca.commands.register('read-aloud.togglePlayPause', async () => {
      await this.ready
      this.toggle()
      return this.statusLabel()
    })
    this.orca.commands.register('read-aloud.stop', async () => {
      await this.ready
      this.error = null
      this.controller.stop()
      this.activePrefetch.clear()
      this.lastPrefetchIndex = -1
      this.currentEdgeSpeaker()?.cancelPending?.()
      return '已停止朗读'
    })
  }

  private async init(): Promise<void> {
    await this.loadSettings()
    await this.restoreContent()
    this.orca.settings.onDidChange(async ({ key }: { key: string }) => {
      if (!(SETTING_KEYS as readonly string[]).includes(key)) return
      await this.loadSettings()
      this.onSettingsApplied(key)
    })
    if (this.autoReadOnCopy) this.startPolling()
    this.pushState()
  }

  private async loadSettings(): Promise<void> {
    const read = async (key: string, fallback: unknown): Promise<unknown> => {
      try {
        const value = await this.orca.settings.get(key)
        return value === undefined || value === null ? fallback : value
      } catch {
        return fallback
      }
    }
    const engine = (await read('engine', DEFAULTS.engine)) as EngineSetting
    const rate = (await read('rate', DEFAULTS.rate)) as number
    const voice = (await read('voice', DEFAULTS.voice)) as string
    const autoRead = (await read('autoReadOnCopy', DEFAULTS.autoReadOnCopy)) as boolean
    const skipCode = (await read('skipCodeBlocks', DEFAULTS.skipCodeBlocks)) as boolean
    this.engineSetting = normalizeEngine(engine)
    // Tests and `orca plugin check` inject the silent fake engine via env,
    // because the manifest's declared enum intentionally has no such value.
    const envEngine = process.env.READ_ALOUD_ENGINE
    if (envEngine && ['auto', 'edge', 'system', 'fake'].includes(envEngine)) {
      this.engineSetting = envEngine as EngineSetting
    }
    this.rate = RATE_STEPS.includes(rate) ? rate : DEFAULTS.rate
    this.voice = typeof voice === 'string' ? voice : DEFAULTS.voice
    this.autoReadOnCopy = Boolean(autoRead)
    this.skipCodeBlocks = Boolean(skipCode)
  }

  /** Applies a live change coming from the panel or the Settings UI. */
  private onSettingsApplied(key: string): void {
    switch (key) {
      case 'engine':
        this.stickyFailure = false
        this.engineActive = null
        this.engineLabel = ''
        this.notice = null
        this.invalidatePrefetch('引擎变更')
        break
      case 'rate':
        this.invalidatePrefetch('语速变更')
        this.controller.setRate(this.rate)
        break
      case 'voice':
        this.invalidatePrefetch('音色变更')
        this.controller.setVoice(this.voice)
        break
      case 'autoReadOnCopy':
        if (this.autoReadOnCopy) this.startPolling()
        else this.stopPolling()
        break
      case 'skipCodeBlocks':
        // Re-split the stored text so the panel reflects the new setting.
        if (this.sourceText) this.sentences = prepareSentences(this.sourceText, { skipCodeBlocks: this.skipCodeBlocks })
        break
    }
    this.pushState()
  }

  private async restoreContent(): Promise<void> {
    try {
      const stored = (await this.orca.storage.get(STORAGE_CONTENT)) as PersistedContent | null
      if (stored && typeof stored.text === 'string' && stored.text) {
        this.sourceText = stored.text
        this.sentences = prepareSentences(stored.text, { skipCodeBlocks: this.skipCodeBlocks })
      }
    } catch {
      // storage unavailable or unreadable: start empty
    }
  }

  // ---------- playback policy ----------

  /** Speaker handle handed to PlaybackController; routes to the selected engine. */
  private speakerProxy(): Speaker {
    return {
      speak: async (text, opts) => {
        try {
          return await this.speakWithPreferred(text, opts)
        } catch (err) {
          if (this.disposed) return 'interrupted'
          // "auto" mode: on the first Edge failure, downgrade to the system
          // engine for the rest of the session and speak this sentence right
          // away — the user must never be left in silence with an error.
          if (this.engineSetting === 'auto' && !this.stickyFailure && this.engineActive === 'edge') {
            this.stickyFailure = true
            const detail = err instanceof Error ? err.message : String(err)
            this.log(`Edge 合成/播放失败，自动降级到系统离线语音：${detail}`)
            const system = await this.getOrBuild('system', ReadAloudPlugin.systemFactory)
            if (!system) {
              this.log('未找到可用的系统离线语音，降级失败')
              throw err
            }
            this.notice = `Edge 语音超时/失败，已自动切换到系统离线语音`
            this.engineActive = system.id
            this.engineLabel = system.label
            this.pushState()
            // Speak the interrupted sentence immediately via the offline engine.
            const outcome = await system.speak(text, opts)
            this.log(`降级后系统语音播放完成：${outcome}`)
            return outcome
          }
          throw err
        }
      },
      stop: () => {
        for (const speaker of this.speakers.values()) speaker.stop()
      }
    }
  }

  private nextPlayableText(currentIndex: number): string | null {
    const next = this.sentences[currentIndex + 1]
    return next && next.kind === 'text' ? next.text : null
  }

  private currentEdgeSpeaker(): EngineSpeaker | null {
    const speaker = this.speakers.get('edge')
    return speaker && speaker.prepare && speaker.invalidate ? speaker : null
  }

  /**
   * Prefetch pipeline: while sentence i plays, sentences i+1..i+3 are
   * synthesized in the background (at most 2 in flight), so sentence i+1
   * starts from a ready file instead of paying a ~1.4s network synthesis.
   * Always reads CURRENT settings — never stale opts from a previous sentence.
   */
  private async prefetchFrom(index: number): Promise<void> {
    const activePrefetch = this.activePrefetch
    // The very first sentence reaches this hook before the Edge speaker is
    // built (the run loop emits before speakWithPreferred runs), so build it
    // here — this also warms the synthesizer and the resident player.
    const preferred = await resolvePreferredSpeaker(this.engineSetting)
    if (preferred !== 'edge' || this.stickyFailure || this.disposed) return
    const speaker = await this.getOrBuild('edge', async () =>
      ReadAloudPlugin.edgeFactory((m) => this.log(m))
    )
    if (!speaker?.prepare || this.disposed || activePrefetch !== this.activePrefetch) return
    const opts = { rate: this.rate, voice: this.voice }
    let issued = 0
    for (let k = 1; k <= PREFETCH_LOOKAHEAD; k++) {
      if (activePrefetch.size >= PREFETCH_CONCURRENCY) break
      const sentence = this.sentences[index + k]
      if (!sentence || sentence.kind !== 'text') continue
      const key = `${opts.voice}|${opts.rate}|${sentence.text}`
      if (activePrefetch.has(key)) continue
      activePrefetch.add(key)
      issued += 1
      this.log(`后台预取第 ${index + k + 1}/${this.sentences.length} 句（rate=${opts.rate}）`)
      void speaker
        .prepare(sentence.text, opts)
        .finally(() => activePrefetch.delete(key))
    }
    if (issued) this.log(`预取队列已补充（在飞 ${activePrefetch.size} 个）`)
  }

  /** Invalidates queued prefetch for an old playback context. */
  private invalidatePrefetch(reason: string): void {
    this.activePrefetch = new Set()
    this.lastPrefetchIndex = -1
    const speaker = this.currentEdgeSpeaker()
    if (speaker) {
      speaker.invalidate?.()
      this.log(`旧预取队列已标记失效：${reason}`)
    }
  }

  private async speakWithPreferred(
    text: string,
    opts: { rate: number; voice: string }
  ): Promise<'done' | 'interrupted'> {
    const preferred = await resolvePreferredSpeaker(this.engineSetting)
    // In "auto", a sticky Edge failure must stop future sentences from even
    // trying Edge again — otherwise sentence 2 fails after sentence 1 fell back.
    const useEdge = preferred === 'edge' && !(this.engineSetting === 'auto' && this.stickyFailure)
    if (preferred === 'fake' || !preferred) {
      const fake = await this.getOrBuild('fake', async () => new FakeSpeakerWrapper())
      if (!fake) return 'interrupted'
      this.engineActive = 'fake'
      this.engineLabel = fake.label
      this.pushState()
      return fake.speak(text, opts)
    }
    if (useEdge) {
      const edge = await this.getOrBuild('edge', async () => ReadAloudPlugin.edgeFactory((m) => this.log(m)))
      if (!edge) return 'interrupted'
      this.engineActive = 'edge'
      this.engineLabel = `Edge 神经语音（${edgeVoiceLabel(this.voice)}）`
      edge.prewarm?.()
      this.pushState()
      // The index-0 pushState fired before the speaker existed; re-run the
      // lookahead now that the synthesizer is available.
      void this.prefetchFrom(this.controller.snapshot.index)
      return edge.speak(text, opts)
    }
    const system = await this.getOrBuild('system', ReadAloudPlugin.systemFactory)
    if (this.disposed) return 'interrupted'
    if (!system) throw new Error('未找到可用的系统离线语音（Windows SAPI / macOS say / Linux espeak）')
    this.engineActive = system.id
    this.engineLabel = system.label
    this.pushState()
    return system.speak(text, opts)
  }

  private readonly building = new Map<string, Promise<EngineSpeaker | null>>()

  private async getOrBuild(
    key: string,
    build: () => Promise<EngineSpeaker | null>
  ): Promise<EngineSpeaker | null> {
    if (this.disposed) return null
    const existing = this.speakers.get(key)
    if (existing) return existing
    // Concurrent callers (prefetch + playback) must share one build, or two
    // full speaker stacks (synthesizer + resident player) get created.
    const inflight = this.building.get(key)
    if (inflight) return inflight
    const promise = (async () => {
      const built = await build()
      if (this.disposed) {
        await built?.dispose()
        return null
      }
      if (built) this.speakers.set(key, built)
      return built
    })().finally(() => this.building.delete(key))
    this.building.set(key, promise)
    return promise
  }

  private playText(text: string, origin: 'manual' | 'clipboard'): void {
    this.clipboardEpoch += 1
    this.log(`开始新文本：${origin === 'clipboard' ? '检测到新剪贴板' : '手动请求'}（${Array.from(text).length} 字）`)
    this.error = null
    this.notice = null
    this.stickyFailure = false
    this.invalidatePrefetch('新文本')
    this.lastPrefetchIndex = -1
    this.sourceText = text
    this.sentences = prepareSentences(text, { skipCodeBlocks: this.skipCodeBlocks })
    if (!this.sentences.length) {
      this.error = '没有可朗读的内容'
      this.pushState()
      return
    }
    void this.orca.storage.set(STORAGE_CONTENT, { text, savedAt: Date.now() }).catch(() => {})
    this.controller.start(this.sentences, 0)
    if (origin === 'clipboard') {
      this.clipboardBaselined = true
      this.lastClipboardSeen = text.replace(/\r\n?/g, '\n').trim()
    } else {
      // A manual request must not be displaced by an old clipboard value.
      this.clipboardBaselined = false
      this.lastClipboardSeen = null
    }
  }

  private toggle(): void {
    this.error = null
    const { status, total } = this.controller.snapshot
    if (status === 'playing') this.controller.pause()
    else if (status === 'paused') this.controller.resume()
    else if (total > 0) this.controller.jump(0)
    else void this.readClipboardAndPlay()
  }

  private async readClipboardAndPlay(): Promise<void> {
    const text = await this.readClipboard()
    if (!isPlayable(text)) {
      this.error = '剪贴板没有可朗读的文本'
      this.pushState()
      return
    }
    this.playText(text, 'manual')
  }

  /**
   * Reads the clipboard. Tests can inject text via ReadAloudPlugin.clipboardOverride
   * so they never touch the real system clipboard.
   */
  private async readClipboard(): Promise<string> {
    if (ReadAloudPlugin.clipboardOverride) return ReadAloudPlugin.clipboardOverride()
    if (this.engineSetting === 'fake') return ''
    return readClipboardText()
  }

  // ---------- clipboard polling ----------

  private startPolling(): void {
    if (this.pollTimer || pollMs() === 0 || this.disposed) return
    this.pollTimer = setInterval(() => void this.pollClipboard(), pollMs())
    void this.pollClipboard()
  }

  private stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = null
  }

  private async pollClipboard(): Promise<void> {
    if (!this.autoReadOnCopy || this.pollBusy || this.disposed) return
    this.pollBusy = true
    const epoch = this.clipboardEpoch
    try {
      const text = (await this.readClipboard()).replace(/\r\n?/g, '\n').trim()
      if (this.disposed || epoch !== this.clipboardEpoch) return
      if (!this.clipboardBaselined) {
        // First observation after start: baseline, do not play it.
        this.clipboardBaselined = true
        this.lastClipboardSeen = text
        return
      }
      if (text === this.lastClipboardSeen || text === this.sourceText.replace(/\r\n?/g, '\n').trim()) return
      if (!isPlayable(text)) return
      this.lastClipboardSeen = text
      this.playText(text, 'clipboard')
    } catch (err) {
      // Clipboard readers can fail transiently (e.g. locked); retry next tick.
      this.log(`剪贴板轮询读取失败，保持当前播放：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      this.pollBusy = false
    }
  }

  // ---------- state plumbing ----------

  private applySettings(patch: SettingsPatch): void {
    const changed: string[] = []
    if (patch.engine !== undefined && ['auto', 'edge', 'system', 'fake'].includes(patch.engine)) {
      if (patch.engine !== this.engineSetting) changed.push('engine')
      this.engineSetting = patch.engine
    }
    if (patch.rate !== undefined && RATE_STEPS.includes(patch.rate)) {
      if (patch.rate !== this.rate) changed.push('rate')
      this.rate = patch.rate
    }
    if (typeof patch.voice === 'string' && patch.voice !== this.voice) {
      changed.push('voice')
      this.voice = patch.voice
    }
    if (typeof patch.autoReadOnCopy === 'boolean' && patch.autoReadOnCopy !== this.autoReadOnCopy) {
      changed.push('autoReadOnCopy')
      this.autoReadOnCopy = patch.autoReadOnCopy
    }
    if (typeof patch.skipCodeBlocks === 'boolean' && patch.skipCodeBlocks !== this.skipCodeBlocks) {
      changed.push('skipCodeBlocks')
      this.skipCodeBlocks = patch.skipCodeBlocks
    }
    for (const key of changed) {
      void this.orca.settings.set(key, this.settingValue(key) as JsonValue).catch(() => {})
    }
    for (const key of changed) this.onSettingsApplied(key)
  }

  private settingValue(key: string): unknown {
    switch (key) {
      case 'engine':
        return this.engineSetting
      case 'rate':
        return this.rate
      case 'voice':
        return this.voice
      case 'autoReadOnCopy':
        return this.autoReadOnCopy
      case 'skipCodeBlocks':
        return this.skipCodeBlocks
      default:
        return null
    }
  }

  private async listVoices(): Promise<VoiceOption[]> {
    if (this.engineSetting === 'fake' || this.engineActive === 'fake') {
      return [{ id: '', label: '测试语音' }]
    }
    const preferred = await resolvePreferredSpeaker(this.engineSetting)
    if (preferred === 'edge' && !this.stickyFailure) return listVoicesForEngine('edge')
    if (preferred === 'system') {
      const system = await this.getOrBuild('system', ReadAloudPlugin.systemFactory)
      if (!system) return []
      return listVoicesForEngine(system.id)
    }
    if (this.engineActive) return listVoicesForEngine(this.engineActive)
    return listVoicesForEngine('edge')
  }

  private state(): ReadAloudState {
    const snap = this.controller.snapshot
    return {
      status: snap.status,
      index: snap.index,
      total: Math.max(snap.total, this.sentences.length),
      sentences: this.sentences,
      engine: this.engineSetting,
      engineActive: this.engineActive,
      engineLabel: this.engineLabel,
      rate: this.rate,
      voice: this.voice,
      autoReadOnCopy: this.autoReadOnCopy,
      skipCodeBlocks: this.skipCodeBlocks,
      error: this.error,
      notice: this.notice
    }
  }

  private statusLabel(): string {
    const snap = this.controller.snapshot
    if (snap.status === 'playing') return `朗读中 ${snap.index + 1}/${snap.total}`
    if (snap.status === 'paused') return `已暂停 ${snap.index + 1}/${snap.total}`
    return '待机'
  }

  private pushState(): void {
    const state = this.state()
    void this.orca.panels.post('state.changed', { state })
    void this.updateStatusBar(state)
    if (state.status === 'playing' && state.index !== this.lastPrefetchIndex) {
      this.lastPrefetchIndex = state.index
      void this.prefetchFrom(state.index)
    }
  }

  private async updateStatusBar(state: ReadAloudState): Promise<void> {
    try {
      if (state.status === 'playing') {
        await this.orca.host.call('statusBar.update', {
          id: 'read-aloud-status',
          text: `朗读中 ${state.index + 1}/${state.total}`,
          icon: 'pause',
          tone: 'accent',
          tooltip: 'Read Aloud：正在朗读，点击暂停'
        })
      } else if (state.status === 'paused') {
        await this.orca.host.call('statusBar.update', {
          id: 'read-aloud-status',
          text: `已暂停 ${state.index + 1}/${state.total}`,
          icon: 'play',
          tone: 'warning',
          tooltip: 'Read Aloud：已暂停，点击继续'
        })
      } else {
        await this.orca.host.call('statusBar.update', {
          id: 'read-aloud-status',
          text: '待机',
          icon: 'play',
          tone: 'neutral',
          tooltip: this.sentences.length
            ? `Read Aloud：有 ${this.sentences.length} 句可朗读，点击重播`
            : 'Read Aloud：点击后朗读剪贴板'
        })
      }
    } catch {
      // Status bar is optional polish; failures must not break playback.
    }
  }
}

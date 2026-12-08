// Panel <-> worker contract, declared once; src/panel.tsx and src/worker.ts both read it.
// Also carries the shared data types used on both sides.

/** One readable item: a spoken sentence or a skipped code block. */
export interface Sentence {
  kind: 'text' | 'code'
  /** For text: the cleaned, TTS-ready sentence. For code: '' (not spoken). */
  text: string
  /** Human hint, e.g. "ts · 12 行代码". */
  info?: string
}

export type EngineSetting = 'auto' | 'edge' | 'system' | 'fake'
export type PlayStatus = 'idle' | 'playing' | 'paused'

/** Full UI state the worker pushes to every open panel. */
export interface ReadAloudState {
  status: PlayStatus
  /** Index of the current sentence (meaningful while playing/paused). */
  index: number
  total: number
  sentences: Sentence[]
  /** The engine the user configured. */
  engine: EngineSetting
  /** The engine actually used for the last/current playback, null before first play. */
  engineActive: string | null
  /** Human label of engineActive, e.g. "Edge 神经语音（晓晓）". */
  engineLabel: string
  rate: number
  voice: string
  autoReadOnCopy: boolean
  skipCodeBlocks: boolean
  error: string | null
  /** Non-blocking info, e.g. "Edge 超时，已自动切换到系统离线语音". */
  notice: string | null
}

export interface VoiceOption {
  id: string
  label: string
}

export interface SettingsPatch {
  engine?: EngineSetting
  rate?: number
  voice?: string
  autoReadOnCopy?: boolean
  skipCodeBlocks?: boolean
}

export interface StateOutput {
  state: ReadAloudState
}

export interface VoicesOutput {
  engineActive: string | null
  voices: VoiceOption[]
}

declare module 'orca' {
  interface PluginRequests {
    /** Current full state. */
    'state.get': { output: StateOutput }
    /** Clean + split `text` and start playing it from the beginning. */
    'text.play': { input: { text: string }; output: StateOutput }
    /** Read the clipboard and start playing it. */
    'clipboard.play': { output: StateOutput & { textLength: number } }
    'playback.toggle': { output: StateOutput }
    'playback.pause': { output: StateOutput }
    'playback.resume': { output: StateOutput }
    'playback.stop': { output: StateOutput }
    /** Start (or restart while playing) from `index`. */
    'playback.start': { input: { index: number }; output: StateOutput }
    /** Update persisted preferences; applies live. */
    'settings.update': { input: { patch: SettingsPatch }; output: StateOutput }
    /** Voice options for the engine that would be used now. */
    'voices.list': { output: VoicesOutput }
  }
  interface PluginPanelEvents {
    /** Pushed whenever the worker's state changes (including progress). */
    'state.changed': { state: ReadAloudState }
  }
}

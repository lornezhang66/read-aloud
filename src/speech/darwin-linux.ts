// macOS and Linux speech backends.
//  - SaySpeaker (macOS): one `say` process per sentence; exit = done, kill = stop.
//  - EspeakSpeaker (Linux): espeak-ng / espeak / spd-say per sentence.
//  - SimpleAudioPlayer: spawns a per-file player process (afplay / mpv / ffplay /
//    mpg123); exit = done, kill = stop.

import { spawn } from 'node:child_process'
import { commandExists, killProcess } from './procs'

export type SimpleOutcome = 'done' | 'interrupted'

function runBlocking(command: string, args: string[], onSpawned?: (child: import('node:child_process').ChildProcess) => void): Promise<SimpleOutcome> {
  return new Promise((resolve, reject) => {
    let settled = false
    let child: import('node:child_process').ChildProcess
    try {
      child = spawn(command, args, { stdio: 'ignore', windowsHide: true })
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)))
      return
    }
    const finish = (outcome: SimpleOutcome) => {
      if (settled) return
      settled = true
      resolve(outcome)
    }
    child.on('error', (err) => {
      if (settled) return
      settled = true
      reject(err)
    })
    child.on('exit', (code) => finish(code === 0 ? 'done' : 'interrupted'))
    onSpawned?.(child)
  })
}

/** Tracks the latest spawned process so stop() can kill it. */
class CurrentProcess {
  child: import('node:child_process').ChildProcess | null = null
}

/**
 * Runs one blocking playback per call and keeps a handle on the running one so
 * stop() kills it. If stop() is called before the process spawns, the spawn is
 * aborted via the returned promise chain.
 */
export class KillableRunner {
  private readonly current = new CurrentProcess()
  private stopped = false
  private seq = 0

  run(command: string, args: string[]): Promise<SimpleOutcome> {
    const mySeq = ++this.seq
    this.stopped = false
    return runBlocking(command, args, (child) => {
      this.current.child = child
      child.on('exit', () => {
        if (this.current.child === child) this.current.child = null
      })
    }).then((outcome) => {
      // A stop() that landed while spawning must not report success.
      if (this.stopped && mySeq === this.seq) return 'interrupted' as const
      return outcome
    })
  }

  stop(): void {
    this.stopped = true
    this.seq += 1
    killProcess(this.current.child)
    this.current.child = null
  }
}

const DEFAULT_SAY_RATE_WPM = 175

export class SaySpeaker {
  private readonly runner = new KillableRunner()

  speak(text: string, opts: { rate: number; voice: string }): Promise<SimpleOutcome> {
    const args: string[] = []
    if (opts.voice) args.push('-v', opts.voice)
    args.push('-r', String(Math.round(DEFAULT_SAY_RATE_WPM * opts.rate)))
    args.push(text)
    return this.runner.run('say', args)
  }

  stop(): void {
    this.runner.stop()
  }

  dispose(): void {
    this.runner.stop()
  }

  static async listVoices(): Promise<string[]> {
    return new Promise((resolve) => {
      const child = spawn('say', ['-v', '?'], { windowsHide: true })
      let out = ''
      child.stdout!.setEncoding('utf8')
      child.stdout!.on('data', (c: string) => (out += c))
      child.on('error', () => resolve([]))
      child.on('exit', () => {
        // Lines look like: "Tingting         zh_CN    # 你好"
        const names: string[] = []
        for (const line of out.split('\n')) {
          const m = /^([A-Za-z][A-Za-z0-9_.\- ]{1,30}?)\s{2,}([a-z]{2,3}_[A-Za-z]{2,4})\b/.exec(line)
          if (m) names.push(m[1].trim())
        }
        resolve(names.slice(0, 60))
      })
      setTimeout(() => {
        killProcess(child)
        resolve([])
      }, 5000)
    })
  }
}

const DEFAULT_ESPEAK_RATE_WPM = 175

export class EspeakSpeaker {
  private readonly runner = new KillableRunner()
  private command: string | null = null

  static async available(): Promise<'espeak-ng' | 'espeak' | 'spd-say' | null> {
    if (await commandExists('espeak-ng', ['--version'])) return 'espeak-ng'
    if (await commandExists('espeak', ['--version'])) return 'espeak'
    if (await commandExists('spd-say', ['--version'])) return 'spd-say'
    return null
  }

  async speak(text: string, opts: { rate: number; voice: string }): Promise<SimpleOutcome> {
    if (!this.command) this.command = await EspeakSpeaker.available()
    const command = this.command
    if (!command) throw new Error('未找到 espeak-ng / espeak / spd-say，无法使用系统离线语音')
    const wpm = String(Math.round(DEFAULT_ESPEAK_RATE_WPM * opts.rate))
    if (command === 'spd-say') {
      // -w waits until playback finishes; rate offset relative to default (-100..100).
      const offset = Math.round((opts.rate - 1) * 100)
      return this.runner.run('spd-say', ['-w', '-r', String(offset), text])
    }
    const args = ['-s', wpm]
    if (opts.voice) args.push('-v', opts.voice)
    else if (needsChinese(text)) args.push('-v', 'cmn')
    args.push(text)
    return this.runner.run(command, args)
  }

  stop(): void {
    this.runner.stop()
  }

  dispose(): void {
    this.runner.stop()
  }

  static async listVoices(): Promise<string[]> {
    for (const command of ['espeak-ng', 'espeak']) {
      if (!(await commandExists(command, ['--version']))) continue
      return new Promise((resolve) => {
        const child = spawn(command, ['--voices'], { windowsHide: true })
        let out = ''
        child.stdout!.setEncoding('utf8')
        child.stdout!.on('data', (c: string) => (out += c))
        child.on('error', () => resolve([]))
        child.on('exit', () => {
          // Columns: Pty Age Gender VoiceName       Language / Other
          const names: string[] = []
          for (const line of out.split('\n').slice(1)) {
            const m = /^\s*\d+\s+\S+\s+\S+\s+(\S+)\s+(\S+)/.exec(line)
            if (m) names.push(`${m[2]} (${m[1]})`)
          }
          resolve(names.slice(0, 60))
        })
        setTimeout(() => {
          killProcess(child)
          resolve([])
        }, 5000)
      })
    }
    return []
  }
}

function needsChinese(text: string): boolean {
  return /[一-鿿㐀-䶿]/.test(text)
}

/** Plays a local audio file (mp3/wav) per platform; exit = done, kill = stop. */
export class SimpleAudioPlayer {
  private readonly runner = new KillableRunner()
  private linuxCommand: { command: string; args: (file: string) => string[] } | null | undefined

  async play(file: string): Promise<SimpleOutcome> {
    if (process.platform === 'darwin') return this.runner.run('afplay', [file])
    if (process.platform === 'linux') {
      const resolved = await this.resolveLinuxCommand()
      if (!resolved) throw new Error('未找到 mpv / ffplay / mpg123，无法播放 Edge 语音音频')
      return this.runner.run(resolved.command, resolved.args(file))
    }
    throw new Error(`${process.platform} 不支持该播放方式`)
  }

  private async resolveLinuxCommand(): Promise<{ command: string; args: (file: string) => string[] } | null> {
    if (this.linuxCommand !== undefined) return this.linuxCommand
    const candidates = [
      { command: 'mpv', probe: ['--version'], args: (f: string) => ['--no-video', '--really-quiet', f] },
      { command: 'ffplay', probe: ['-version'], args: (f: string) => ['-nodisp', '-autoexit', '-loglevel', 'quiet', f] },
      { command: 'mpg123', probe: ['--version'], args: (f: string) => ['-q', f] }
    ]
    for (const c of candidates) {
      if (await commandExists(c.command, c.probe)) {
        this.linuxCommand = { command: c.command, args: c.args }
        return this.linuxCommand
      }
    }
    this.linuxCommand = null
    return null
  }

  /** No resident process to warm on macOS/Linux (per-file player spawns). */
  prewarm(): void {}

  stop(): void {
    this.runner.stop()
  }

  dispose(): void {
    this.runner.stop()
  }
}

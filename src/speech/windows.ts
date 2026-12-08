// Windows speech backends:
//  - SapiSpeaker: system offline voices via System.Speech in a persistent
//    PowerShell host (stdin JSON requests, stdout JSON events, kill-to-stop:
//    SAPI's synchronous Speak makes the host unreadable while talking).
//  - WindowsMp3Player + MciProtocol: resident PowerShell playback host fed
//    PLAY/STOP/QUIT over stdin, so switching sentences never pays the
//    300-500ms PowerShell cold start. The previous sentence's MCI device
//    stays open until the next one renders (rapid sequential open/close of
//    the mpegvideo driver fails with MCI error 266).

import type { ChildProcess } from 'node:child_process'
import { encodePs, killProcess, resolveWindowsShell, spawnLineProcess, writeLine } from './procs'

interface PendingSpeak {
  resolve: (outcome: 'done' | 'interrupted') => void
  reject: (err: Error) => void
}

const SAPI_HOST_SCRIPT = `
$ErrorActionPreference = 'Stop'
try { [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim() -eq '') { continue }
  $msg = $line | ConvertFrom-Json
  try {
    if ($msg.voice) { $synth.SelectVoice([string]$msg.voice) }
    $synth.Rate = [int]$msg.rate
    $synth.Speak([string]$msg.text) | Out-Null
    [Console]::Out.WriteLine((@{ event = 'done'; id = [string]$msg.id } | ConvertTo-Json -Compress))
  } catch {
    $err = ($_ | Out-String) -replace "\\r?\\n", ' '
    [Console]::Out.WriteLine((@{ event = 'error'; id = [string]$msg.id; message = $err } | ConvertTo-Json -Compress))
  }
}
`

const MCI_RESIDENT_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Native -Name WinMM -MemberDefinition '[DllImport("winmm.dll")] public static extern int mciSendString(string cmd, System.Text.StringBuilder ret, int retSize, IntPtr hwnd);'
$sync = [hashtable]::Synchronized(@{})
$sync.stop = $false
$sync.playing = $false
$sync.prevAlias = ''
$sync.out = [Console]::Out

# Playback must run on an STA thread: the mpegvideo (DirectShow) driver
# fails to load from MTA runspace threads (MCI error 266).
function New-StaRunspace {
  $rs = [runspacefactory]::CreateRunspace()
  $rs.ApartmentState = [System.Threading.ApartmentState]::STA
  $rs.Open()
  return $rs
}

$idleRs = New-StaRunspace
$idle = [powershell]::Create()
$idle.Runspace = $idleRs

$playScript = {
  param([string]$file, [string]$id, $sync)
  $sb = New-Object System.Text.StringBuilder(256)
  $alias = 'ra' + $id
  try {
    # Do NOT close the previous sentence's device before opening: reloading the
    # mpegvideo driver on rapid sequential opens fails (MCI 266). The previous
    # device instance stays registered until the NEXT sentence is rendering.
    $r = [Native.WinMM]::mciSendString(('open "' + $file + '" type mpegvideo alias ' + $alias), $sb, 256, [IntPtr]::Zero)
    if ($r -ne 0) {
      $sync.out.WriteLine((@{ event = 'error'; id = $id; message = ('MCI open failed: ' + $r) } | ConvertTo-Json -Compress))
      return
    }
    [void][Native.WinMM]::mciSendString(('play ' + $alias), $sb, 256, [IntPtr]::Zero)
    $retiredPrev = $false
    while ($true) {
      if ($sync.stop) {
        [void][Native.WinMM]::mciSendString(('close ' + $alias), $sb, 256, [IntPtr]::Zero)
        $sync.out.WriteLine((@{ event = 'interrupted'; id = $id } | ConvertTo-Json -Compress))
        return
      }
      $sb2 = New-Object System.Text.StringBuilder(256)
      [void][Native.WinMM]::mciSendString(('status ' + $alias + ' mode'), $sb2, 256, [IntPtr]::Zero)
      $mode = $sb2.ToString()
      if ($mode -eq 'playing' -and -not $retiredPrev) {
        if ($sync.prevAlias -and $sync.prevAlias -ne $alias) {
          [void][Native.WinMM]::mciSendString(('close ' + $sync.prevAlias), $sb, 256, [IntPtr]::Zero)
        }
        $sync.prevAlias = $alias
        $retiredPrev = $true
      }
      if ($mode -eq 'stopped') {
        # Sentence finished: keep THIS device open so the driver stays loaded;
        # the next play retires it once its own device starts rendering.
        if (-not $retiredPrev) {
          if ($sync.prevAlias -and $sync.prevAlias -ne $alias) {
            [void][Native.WinMM]::mciSendString(('close ' + $sync.prevAlias), $sb, 256, [IntPtr]::Zero)
          }
          $sync.prevAlias = $alias
        }
        $sync.out.WriteLine((@{ event = 'done'; id = $id } | ConvertTo-Json -Compress))
        return
      }
      Start-Sleep -Milliseconds 40
    }
  } catch {
    $sync.out.WriteLine((@{ event = 'error'; id = $id; message = ($_ | Out-String) } | ConvertTo-Json -Compress))
  } finally {
    $sync.playing = $false
  }
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line.Trim() -eq '') { continue }
  $msg = $line | ConvertFrom-Json
  $cmd = [string]$msg.cmd
  if ($cmd -eq 'quit') {
    [void][Native.WinMM]::mciSendString('close all', $sb, 256, [IntPtr]::Zero)
    break
  }
  if ($cmd -eq 'stop') { $sync.stop = $true; continue }
  if ($cmd -eq 'play') {
    # PLAY implies stopping the previous sentence: wait for it to observe the
    # stop flag (max 2s) so two runspaces never play over each other.
    $sync.stop = $true
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sync.playing -and $sw.ElapsedMilliseconds -lt 2000) { Start-Sleep -Milliseconds 5 }
    $sync.stop = $false
    $sync.playing = $true
    # Use the pre-warmed STA runspace (its creation cost was paid at startup)
    # and mint the next one so the following sentence also dispatches instantly.
    $ps = $idle
    $idleRs = New-StaRunspace
    $idle = [powershell]::Create()
    $idle.Runspace = $idleRs
    [void]$ps.AddScript($playScript)
    [void]$ps.AddArgument([string]$msg.file)
    [void]$ps.AddArgument([string]$msg.id)
    [void]$ps.AddArgument($sync)
    [void]$ps.BeginInvoke()
  }
}
`

interface HostState {
  child: ChildProcess | null
  shell: string | null
  exited: boolean
  currentId: string | null
  pending: Map<string, PendingSpeak>
}

/** Shared JSON-line host scaffolding: lazy spawn, kill-to-stop, restart on next use. */
abstract class WindowsJsonHost {
  protected state: HostState
  protected scriptB64: string

  constructor(script: string) {
    this.scriptB64 = encodePs(script)
    this.state = { child: null, shell: null, exited: true, currentId: null, pending: new Map() }
  }

  protected async ensureHost(): Promise<ChildProcess> {
    if (this.state.child && !this.state.exited) return this.state.child
    const shell = this.state.shell ?? (await resolveWindowsShell())
    this.state.shell = shell
    this.state.exited = false
    this.state.child = spawnLineProcess({
      command: shell,
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', this.scriptB64],
      onLine: (line) => this.onHostLine(line),
      onStderr: () => {},
      onExit: () => {
        this.state.exited = true
        this.state.child = null
        // Any in-flight request dies with the process.
        for (const [id, pending] of this.state.pending) {
          this.state.pending.delete(id)
          if (id === this.state.currentId) pending.resolve('interrupted')
          else pending.reject(new Error('Windows 语音宿主进程已退出'))
        }
        this.state.currentId = null
      }
    })
    return this.state.child
  }

  protected abstract onHostLine(line: string): void

  protected get currentId(): string | null {
    return this.state.currentId
  }

  protected set currentId(id: string | null) {
    this.state.currentId = id
  }

  protected registerPending(id: string, pending: PendingSpeak): void {
    this.state.pending.set(id, pending)
  }

  protected takePending(id: string): PendingSpeak | undefined {
    const pending = this.state.pending.get(id)
    this.state.pending.delete(id)
    return pending
  }

  /** Stops the current playback immediately by killing the host process. */
  stop(): void {
    const child = this.state.child
    if (!child) return
    killProcess(child)
    // Mark the host dead synchronously so the next speak() spawns a fresh one
    // instead of writing to a dying stdin.
    this.state.child = null
    this.state.exited = true
    const current = this.state.currentId
    if (current) {
      this.state.currentId = null
      const pending = this.state.pending.get(current)
      this.state.pending.delete(current)
      pending?.resolve('interrupted')
    }
  }

  dispose(): void {
    killProcess(this.state.child)
    this.state = { child: null, shell: null, exited: true, currentId: null, pending: new Map() }
  }
}

class SapiHost extends WindowsJsonHost {
  constructor() {
    super(SAPI_HOST_SCRIPT)
  }

  protected onHostLine(line: string): void {
    let msg: { event?: string; id?: string; message?: string }
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    const id = msg.id ?? ''
    const pending = this.takePending(id)
    if (!pending) return
    if (msg.event === 'done') pending.resolve('done')
    else pending.reject(new Error(msg.message || 'Windows 语音合成失败'))
  }

  speak(text: string, opts: { rate: number; voice: string }): Promise<'done' | 'interrupted'> {
    // Requests are serialized: the host speaks one sentence at a time. If a
    // speak is somehow still pending, kill and restart for a clean slate.
    if (this.currentId) this.stop()
    const id = `t${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    // SAPI rate: integer -10..10; 1x -> 0, 1.25x -> 2, 1.5x -> 4, 2x -> 8.
    const sapiRate = Math.max(-10, Math.min(10, Math.round((opts.rate - 1) * 8)))
    return this.enqueue(id, { id, text, rate: sapiRate, voice: opts.voice })
  }

  private async enqueue(id: string, request: Record<string, unknown>): Promise<'done' | 'interrupted'> {
    const child = await this.ensureHost()
    return new Promise<'done' | 'interrupted'>((resolve, reject) => {
      this.registerPending(id, { resolve, reject })
      this.currentId = id
      writeLine(child, request)
    })
  }
}

export class SapiSpeaker {
  private readonly host: SapiHost

  constructor() {
    this.host = new SapiHost()
  }

  speak(text: string, opts: { rate: number; voice: string }): Promise<'done' | 'interrupted'> {
    return this.host.speak(text, opts)
  }

  stop(): void {
    this.host.stop()
  }

  dispose(): void {
    this.host.dispose()
  }

  /** Installed voice names, for the panel picker. */
  static async listVoices(): Promise<string[]> {
    const script = encodePs(`
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.GetInstalledVoices() | ForEach-Object { $_.VoiceInfo.Name }
`)
    const shell = await resolveWindowsShell()
    return new Promise((resolve) => {
      const names: string[] = []
      const child = spawnLineProcess({
        command: shell,
        args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', script],
        onLine: (line) => {
          if (!line.startsWith('{')) names.push(line.trim())
        },
        onExit: () => resolve(names)
      })
      setTimeout(() => {
        killProcess(child)
        resolve(names)
      }, 6000)
    })
  }
}

/**
 * Pure protocol state machine between Node and the resident PowerShell host:
 * one in-flight playback, PLAY implies stop-previous, host events settle the
 * pending sentence. Transport is injected so tests drive it without a shell.
 */
export class MciProtocol {
  private pending = new Map<string, PendingSpeak>()
  private currentId: string | null = null
  private seq = 0

  constructor(private readonly send: (msg: Record<string, unknown>) => void) {}

  play(file: string): Promise<'done' | 'interrupted'> {
    // PLAY implies stop-previous: the host script waits for the old sentence
    // to observe the stop before opening the new file.
    if (this.currentId) this.send({ cmd: 'stop' })
    const id = `p${++this.seq}`
    this.currentId = id
    return new Promise<'done' | 'interrupted'>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.send({ cmd: 'play', id, file })
    })
  }

  stop(): void {
    this.send({ cmd: 'stop' })
  }

  /** Feeds one stdout line from the host. */
  onLine(line: string): void {
    let msg: { event?: string; id?: string; message?: string }
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    const event = msg.event ?? ''
    const id = msg.id ?? ''
    if (event === 'ready') return
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    if (this.currentId === id) this.currentId = null
    if (event === 'done') pending.resolve('done')
    else if (event === 'interrupted') pending.resolve('interrupted')
    else pending.reject(new Error(msg.message || 'MCI 播放失败'))
  }

  /** The host process died: settle what was playing as interrupted. */
  onHostExit(): void {
    const current = this.currentId
    this.currentId = null
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      if (id === current) pending.resolve('interrupted')
      else pending.reject(new Error('常驻播放进程意外退出'))
    }
  }
}

export class WindowsMp3Player {
  private child: ChildProcess | null = null
  private shell: string | null = null
  private exited = true
  private starting: Promise<ChildProcess> | null = null
  private disposed = false
  private readonly log: (msg: string) => void
  private protocol = new MciProtocol((msg) => {
    if (this.child && !this.exited) writeLine(this.child, msg)
  })

  constructor(log: (msg: string) => void = () => {}) {
    this.log = log
  }

  /** Spawns the resident host early so its cold start overlaps synthesis. */
  prewarm(): void {
    void this.ensureHost().catch((e: Error) => this.log(`常驻播放进程预启动失败：${e.message}`))
  }

  async play(file: string): Promise<'done' | 'interrupted'> {
    if (this.disposed) throw new Error('播放器已释放')
    await this.ensureHost()
    this.log('常驻播放进程接收 PLAY')
    const outcome = this.protocol.play(file)
    // Safety net: a sentence never renders longer than this even at slow rates.
    return Promise.race([
      outcome,
      new Promise<'interrupted'>((resolve) => {
        setTimeout(() => {
          if (this.disposed) return
          this.log('播放超时保护触发')
          this.stop()
          resolve('interrupted')
        }, 120000)
      })
    ])
  }

  stop(): void {
    this.protocol.stop()
  }

  dispose(): void {
    this.disposed = true
    const child = this.child
    if (child && !this.exited) {
      try {
        writeLine(child, { cmd: 'quit' })
      } catch {
        // stdin already closed
      }
      setTimeout(() => killProcess(child), 400)
    } else {
      killProcess(child)
    }
    this.child = null
    this.exited = true
  }

  private async ensureHost(): Promise<ChildProcess> {
    if (this.child && !this.exited) return this.child
    if (this.starting) return this.starting
    this.starting = this.spawnHost()
    const child = await this.starting
    this.starting = null
    return child
  }

  private async spawnHost(): Promise<ChildProcess> {
    const shell = this.shell ?? (await resolveWindowsShell())
    this.shell = shell
    this.log(`启动常驻播放进程（${shell}）`)
    const child = spawnLineProcess({
      command: shell,
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePs(MCI_RESIDENT_SCRIPT)],
      onLine: (line) => this.protocol.onLine(line),
      onStderr: (text) => this.log(`播放进程 stderr：${text.slice(0, 200)}`),
      onExit: (code) => {
        if (!this.disposed) this.log(`常驻播放进程退出（code=${code}），下次播放时自动重建`)
        this.child = null
        this.exited = true
        this.protocol.onHostExit()
      }
    })
    this.child = child
    this.exited = false
    return child
  }
}

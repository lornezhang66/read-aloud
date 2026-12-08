// Small helpers for driving OS processes: JSON-line protocol over stdio with
// UTF-8 encoding, kill-to-interrupt lifecycle, and binary probing.

import { spawn, type ChildProcess } from 'node:child_process'

export interface LineProcessOptions {
  command: string
  args: string[]
  /** Called for each complete stdout line (without the trailing newline). */
  onLine: (line: string) => void
  /** Called on unexpected stderr output (diagnostics only). */
  onStderr?: (text: string) => void
  /** Called when the process exits. */
  onExit?: (code: number | null) => void
  /** Extra env for the child. */
  env?: Record<string, string>
}

/** Spawns a hidden process speaking newline-delimited JSON/UTF-8 on stdio. */
export function spawnLineProcess(opts: LineProcessOptions): ChildProcess {
  const child = spawn(opts.command, opts.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, ...(opts.env ?? {}) }
  })
  child.stdout!.setEncoding('utf8')
  child.stderr!.setEncoding('utf8')
  let pending = ''
  child.stdout!.on('data', (chunk: string) => {
    pending += chunk
    let idx: number
    while ((idx = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, idx).replace(/\r$/, '')
      pending = pending.slice(idx + 1)
      if (line.trim()) opts.onLine(line)
    }
  })
  child.stderr!.on('data', (chunk: string) => {
    if (opts.onStderr && chunk.trim()) opts.onStderr(chunk.trim())
  })
  child.on('exit', (code) => opts.onExit?.(code))
  child.on('error', () => opts.onExit?.(-1))
  return child
}

export function writeLine(child: ChildProcess, obj: unknown): void {
  child.stdin?.write(JSON.stringify(obj) + '\n')
}

/** Kills a child on any platform, as forcefully as available. */
export function killProcess(child: ChildProcess | null): void {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  try {
    child.kill('SIGKILL')
  } catch {
    // already dead
  }
}

/** Best-effort check whether a command exists and runs (`--version`-free). */
export function commandExists(command: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const done = (ok: boolean) => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    try {
      const child = spawn(command, args, { stdio: 'ignore', windowsHide: true })
      child.on('error', () => done(false))
      child.on('spawn', () => {
        done(true)
        child.kill()
      })
      setTimeout(() => done(false), 3000)
    } catch {
      done(false)
    }
  })
}

/** Windows: resolve a PowerShell executable — pwsh 7 first, then Windows PowerShell. */
export async function resolveWindowsShell(): Promise<string> {
  if (process.platform !== 'win32') return 'powershell.exe'
  if (await commandExists('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'])) return 'pwsh.exe'
  return 'powershell.exe'
}

/** Encodes a PowerShell script for -EncodedCommand (UTF-16LE base64). */
export function encodePs(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

// Cross-platform clipboard reading in the worker (trusted Node).
// Windows: PowerShell Get-Clipboard -Raw with UTF-8 output.
// macOS: pbpaste. Linux: wl-paste (Wayland) / xclip / xsel.

import { spawn } from 'node:child_process'
import { encodePs, resolveWindowsShell } from './speech/procs'

const READ_TIMEOUT_MS = 2000

function runCapturing(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let child: import('node:child_process').ChildProcess
    try {
      child = spawn(command, args, { windowsHide: true })
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)))
      return
    }
    let out = ''
    let errText = ''
    let settled = false
    const done = (err: Error | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.kill()
      } catch {
        // already gone
      }
      if (err) reject(err)
      else resolve(out)
    }
    const timer = setTimeout(() => done(new Error(`读取剪贴板超时：${command}`)), READ_TIMEOUT_MS)
    child.stdout!.setEncoding('utf8')
    child.stderr!.setEncoding('utf8')
    child.stdout!.on('data', (c: string) => (out += c))
    child.stderr!.on('data', (c: string) => (errText += c))
    child.on('error', (e: Error) => done(e))
    child.on('exit', (code) => {
      if (code === 0) done(null)
      else done(new Error(`${command} 退出码 ${code}${errText ? `：${errText.trim().slice(0, 200)}` : ''}`))
    })
  })
}

let cachedShell: string | null = null

export async function readClipboardText(): Promise<string> {
  switch (process.platform) {
    case 'win32': {
      if (!cachedShell) cachedShell = await resolveWindowsShell()
      const script = encodePs(
        `try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}\n` +
          `Get-Clipboard -Raw`
      )
      const out = await runCapturing(cachedShell, [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        script
      ])
      // PowerShell adds one trailing newline; a copied trailing newline would be
      // indistinguishable, so trim exactly the encoding artifact.
      return out.replace(/\r?\n$/, '')
    }
    case 'darwin':
      return runCapturing('pbpaste', []).then((s) => s.replace(/\n$/, ''))
    case 'linux': {
      const attempts: Array<{ command: string; args: string[] }> = [
        { command: 'wl-paste', args: ['--no-newline'] },
        { command: 'xclip', args: ['-selection', 'clipboard', '-out'] },
        { command: 'xsel', args: ['-b', '-o'] }
      ]
      let lastError: Error | null = null
      for (const a of attempts) {
        try {
          return (await runCapturing(a.command, a.args)).replace(/\n$/, '')
        } catch (err) {
          lastError = err instanceof Error ? err : new Error(String(err))
        }
      }
      throw lastError ?? new Error('未找到 wl-paste / xclip / xsel')
    }
    default:
      throw new Error(`当前平台（${process.platform}）暂不支持读取剪贴板`)
  }
}

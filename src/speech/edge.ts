// Edge neural TTS over a minimal hand-rolled WebSocket client (no npm deps).
// One connection per sentence; the service streams mp3 which is written to a
// temp file for the platform player. Pure Node: tls + crypto only.
//
// Every phase is reported through the injected logger so `orca plugin logs`
// shows exactly where a failing sentence stopped (handshake / first frame /
// turn end).

import tls from 'node:tls'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { generateSecMsGecV2, TRUSTED_CLIENT_TOKEN, SEC_MS_GEC_VERSION } from './drm'

export const DEFAULT_EDGE_VOICE = 'zh-CN-XiaoxiaoNeural'

const WSS_HOST = 'speech.platform.bing.com'
const WSS_PATH = '/consumer/speech/synthesize/readaloud/edge/v1'
const OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3'
const CONNECT_TIMEOUT_MS = 8000
/** Max simultaneous Edge synthesis connections (playback keeps one slot). */
const MAX_CONCURRENT_SYNTH = 2
/** Prefetch lookahead depth used by the worker (informational, mirrored there). */
export const PREFETCH_LOOKAHEAD = 3
const TURN_TIMEOUT_MS = 30000

export type EdgeLogger = (msg: string) => void
const noopLog: EdgeLogger = () => {}

export interface EdgeSynthOptions {
  voice: string
  /** Multiplier: 1 | 1.25 | 1.5. */
  rate: number
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function jsDateString(d: Date): string {
  // RFC1123-style stamp with the suffix the service expects, e.g.
  // "Mon, 08 Dec 2025 07:00:00 GMT+0000 (Coordinated Universal Time)".
  return d.toUTCString().replace('GMT', 'GMT+0000 (Coordinated Universal Time)')
}

/**
 * Minimal RFC 6455 client over one TLS socket. Handles:
 *  - bytes coalesced after the 101 handshake (they are handed to this instance,
 *    never dropped — losing them once caused endless "合成超时"),
 *  - fragmented messages (FIN=0 + continuation frames),
 *  - server ping/pong and close,
 *  - explicit close/error reporting with the underlying code.
 */
class WsClient {
  private readonly sock: tls.TLSSocket
  private buffer: Buffer
  private closed = false
  /** Accumulates an in-progress fragmented message (FIN=0). */
  private fragOpcode = 0
  private fragParts: Buffer[] = []
  onMessage: (opcode: number, payload: Buffer) => void = () => {}
  onClose: (err: Error | null) => void = () => {}

  private constructor(sock: tls.TLSSocket, leftover: Buffer, private readonly log: EdgeLogger) {
    this.sock = sock
    this.buffer = leftover
    sock.setNoDelay(true)
    sock.on('data', (chunk: Buffer) => this.consume(chunk))
    sock.on('error', (e: Error) => {
      this.log(`socket error: ${e.message}`)
      this.end(e)
    })
    sock.on('close', () => this.end(null))
  }

  static connect(url: URL, headers: Record<string, string>, log: EdgeLogger): Promise<WsClient> {
    return new Promise((resolve, reject) => {
      const key = crypto.randomBytes(16).toString('base64')
      const request = [
        `GET ${url.pathname}${url.search} HTTP/1.1`,
        `Host: ${url.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
        '\r\n'
      ].join('\r\n')
      let settled = false
      let buffer: Buffer = Buffer.alloc(0)
      let sock: tls.TLSSocket
      const started = Date.now()
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        sock.destroy()
        reject(new Error(`Edge 语音服务握手超时（${CONNECT_TIMEOUT_MS}ms 内未完成 101 升级）`))
      }, CONNECT_TIMEOUT_MS)
      const onData = (chunk: Buffer): void => {
        buffer = Buffer.concat([buffer, chunk])
        const idx = buffer.indexOf('\r\n\r\n')
        if (idx === -1) return
        const head = buffer.slice(0, idx).toString('latin1')
        const leftover = buffer.slice(idx + 4) // WS frames that arrived with the handshake
        sock.removeListener('data', onData)
        clearTimeout(timer)
        if (settled) return
        settled = true
        const statusLine = head.split('\r\n')[0]
        if (!/^HTTP\/1\.1 101/i.test(statusLine)) {
          const date = /Date: ([^\r\n]+)/i.exec(head)?.[1]
          sock.destroy()
          const err = new Error(`Edge 语音服务拒绝连接（${statusLine.trim()}）`) as Error & { serverDate?: string }
          err.serverDate = date
          reject(err)
          return
        }
        log(`握手 101 完成（${Date.now() - started}ms, ${sock.remoteAddress ?? '?'}），随帧到达 ${leftover.length}B`)
        resolve(new WsClient(sock, leftover, log))
      }
      const onFail = (err?: Error): void => {
        clearTimeout(timer)
        if (settled) return
        settled = true
        reject(err ?? new Error('Edge 语音服务连接中断'))
      }
      sock = tls.connect({ host: url.hostname, port: 443, servername: url.hostname }, () => {
        log(`TLS 已连接（${Date.now() - started}ms），发送升级请求`)
        sock.write(request)
      })
      sock.on('data', onData)
      sock.on('error', (e: Error) => onFail(e))
      sock.on('close', () => onFail())
    })
  }

  private consume(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (true) {
      if (this.buffer.length < 2) return
      const b0 = this.buffer[0]
      const b1 = this.buffer[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      let len = b1 & 0x7f
      let off = 2
      if (len === 126) {
        if (this.buffer.length < 4) return
        len = this.buffer.readUInt16BE(2)
        off = 4
      } else if (len === 127) {
        if (this.buffer.length < 10) return
        const big = this.buffer.readBigUInt64BE(2)
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
          this.end(new Error('WS 帧长度超出限制'))
          return
        }
        len = Number(big)
        off = 10
      }
      if (this.buffer.length < off + len) return
      const payload = this.buffer.slice(off, off + len)
      this.buffer = this.buffer.slice(off + len)

      if (opcode === 0x8) {
        // close frame from the server: surface its status code for diagnostics
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 0
        this.log(`服务端关闭连接（close code=${code}）`)
        this.sock.write(this.frame(Buffer.alloc(0), 0x8))
        this.end(new Error(`服务端关闭连接（close code=${code}）`))
        return
      }
      if (opcode === 0x9) {
        this.sock.write(this.frame(payload, 0xa))
        continue
      }
      if (opcode === 0x0 || opcode === 0x1 || opcode === 0x2) {
        // Fragmented message: accumulate continuation frames until FIN.
        if (opcode !== 0x0) {
          this.fragOpcode = opcode
          this.fragParts = [payload]
        } else {
          this.fragParts.push(payload)
        }
        if (fin) {
          const whole = Buffer.concat(this.fragParts)
          const op = this.fragOpcode
          this.fragParts = []
          this.fragOpcode = 0
          this.onMessage(op, whole)
        }
        continue
      }
    }
  }

  private frame(payload: Buffer, opcode: number): Buffer {
    const mask = crypto.randomBytes(4)
    const masked = Buffer.alloc(payload.length)
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4]
    let header: Buffer
    if (payload.length < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | payload.length])
    } else if (payload.length < 65536) {
      header = Buffer.alloc(4)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | 126
      header.writeUInt16BE(payload.length, 2)
    } else {
      header = Buffer.alloc(10)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | 127
      header.writeBigUInt64BE(BigInt(payload.length), 2)
    }
    return Buffer.concat([header, mask, masked])
  }

  sendText(text: string): void {
    if (!this.closed) this.sock.write(this.frame(Buffer.from(text, 'utf8'), 0x1))
  }

  isClosed(): boolean {
    return this.closed
  }

  end(err: Error | null = null): void {
    if (this.closed) return
    this.closed = true
    try {
      this.sock.destroy()
    } catch {
      // socket already gone
    }
    this.onClose(err)
  }
}

/** Stable MP3 name suffix for a sentence, voice and rate. */
export function edgeCacheName(text: string, voice: string, rate: number): string {
  const hash = crypto.createHash('sha1').update(`${voice}|${rate}|${text}`, 'utf8').digest('hex')
  return `${hash}-r${rate}.mp3`
}

interface CacheEntry {
  generation: number
  promise: Promise<string>
}

/**
 * Synthesizes sentences to mp3 files on demand, with request coalescing:
 * identical (text, voice, rate) requests share one in-flight or cached file.
 */
export class EdgeSynthesizer {
  private readonly dir: string
  private readonly cache = new Map<string, string>()
  private readonly pending = new Map<string, CacheEntry>()
  private readonly writes = new Set<Promise<void>>()
  private fileSequence = 0
  private disposal?: Promise<void>
  private readonly log: EdgeLogger
  /** Clock skew vs the service, learned from rejected handshakes (seconds). */
  private skewSeconds = 0
  /** First address family that worked; preferred on later connects. */
  private family: 4 | 6 | undefined = undefined
  /** Bumped by invalidate() to skip queued requests the new context did not reuse. */
  private generation = 0
  private active = 0
  private readonly waiters: Array<() => void> = []
  /** Abort hooks for in-flight synthesis requests (WS clients). */
  private readonly inFlight = new Set<() => void>()

  constructor(log: EdgeLogger = noopLog) {
    this.log = log
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-aloud-tts-'))
  }

  private cacheKey(text: string, opts: EdgeSynthOptions): string {
    return `${opts.voice || DEFAULT_EDGE_VOICE}|${opts.rate}|${text}`
  }

  /** Limit concurrent synthesis, handing released slots directly to waiters. */
  private async withSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= MAX_CONCURRENT_SYNTH) {
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    } else {
      this.active += 1
    }
    try {
      return await fn()
    } finally {
      const next = this.waiters.shift()
      if (next) next()
      else this.active -= 1
    }
  }

  /**
   * Invalidates queued prefetch after a context change. Completed audio and
   * running requests remain reusable by their exact sentence, voice and rate.
   */
  invalidate(): void {
    this.generation += 1
    this.log(`已标记旧预取队列失效（generation=${this.generation}）`)
  }

  /**
   * Aborts in-flight synthesis requests (e.g. playback stopped): pending
   * prefetches reject with a cancellation error; cached files stay usable.
   */
  cancelPending(): void {
    if (!this.inFlight.size) return
    this.log(`取消 ${this.inFlight.size} 个在飞预取请求`)
    for (const cancel of [...this.inFlight]) cancel()
  }

  /** Kicks off synthesis without waiting; resolves when the synth settles. */
  prepare(text: string, opts: EdgeSynthOptions): Promise<void> {
    return this.synthesize(text, opts).then(
      () => undefined,
      (e: Error) => {
        this.log(`预取失败（不影响当前播放）：${e.message}`)
      }
    )
  }

  synthesize(text: string, opts: EdgeSynthOptions): Promise<string> {
    if (this.disposal) return Promise.reject(new Error('Edge 合成器已释放'))
    const key = this.cacheKey(text, opts)
    const cached = this.cache.get(key)
    if (cached) {
      this.log(`缓存命中，直接复用音频（${opts.rate}x）`)
      return Promise.resolve(cached)
    }
    const existing = this.pending.get(key)
    if (existing) {
      existing.generation = this.generation
      return existing.promise
    }
    const entry: CacheEntry = {
      generation: this.generation,
      promise: Promise.resolve().then(() => this.withSlot(async () => {
        if (this.disposal || entry.generation !== this.generation) throw new Error('预取已失效')
        const file = await this.synthesizeUncached(text, opts)
        if (this.disposal) throw new Error('Edge 合成器已释放')
        if (this.cache.size >= 100) {
          const oldest = this.cache.keys().next().value
          if (oldest !== undefined) this.cache.delete(oldest)
        }
        this.cache.set(key, file)
        return file
      })).finally(() => this.pending.delete(key))
    }
    this.pending.set(key, entry)
    return entry.promise
  }

  private buildHeaders(tokenTimestamp: number): { url: URL; headers: Record<string, string> } {
    const muid = crypto.randomBytes(16).toString('hex').toUpperCase()
    const url = new URL(`wss://${WSS_HOST}${WSS_PATH}`)
    url.searchParams.set('TrustedClientToken', TRUSTED_CLIENT_TOKEN)
    url.searchParams.set('Sec-MS-GEC', generateSecMsGecV2(tokenTimestamp + this.skewSeconds))
    url.searchParams.set('Sec-MS-GEC-Version', SEC_MS_GEC_VERSION)
    url.searchParams.set('ConnectionId', crypto.randomBytes(16).toString('hex'))
    return {
      url,
      headers: {
        Pragma: 'no-cache',
        'Cache-Control': 'no-cache',
        Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
        'Accept-Encoding': 'gzip, deflate, br, zstd',
        'Accept-Language': 'en-US,en;q=0.9',
        Cookie: `muid=${muid};`,
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
          'Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0'
      }
    }
  }

  private async synthesizeUncached(text: string, opts: EdgeSynthOptions): Promise<string> {
    // A missing voice name makes the service close the socket (1007); fall back here
    // so no caller can produce an invalid SSML.
    const safeOpts: EdgeSynthOptions = { ...opts, voice: opts.voice || DEFAULT_EDGE_VOICE }
    const audio = await this.requestAudio(text, safeOpts)
    if (this.disposal) throw new Error('Edge 合成器已释放')
    if (!audio.length) throw new Error('Edge 语音服务没有返回音频')
    // Evicted files may still be open in MCI. Publish a fresh path only after writing it.
    const file = path.join(this.dir, `${++this.fileSequence}-${edgeCacheName(text, safeOpts.voice, safeOpts.rate)}`)
    const write = fs.promises.writeFile(file, audio, { flag: 'wx' })
    this.writes.add(write)
    try {
      await write
    } finally {
      this.writes.delete(write)
    }
    return file
  }

  private requestAudio(text: string, opts: EdgeSynthOptions): Promise<Buffer> {
    return this.requestAudioOnce(text, opts).catch((err: Error & { serverDate?: string; retryFamily?: 4 | 6 }) => {
      if (this.disposal) throw err
      // A 403 can mean clock skew: learn the offset from the server Date header
      // and retry exactly once with the corrected time.
      if (err.serverDate) {
        const server = Date.parse(err.serverDate)
        if (Number.isFinite(server)) {
          this.skewSeconds = (server - Date.now()) / 1000
          this.log(`按服务器时间校正时钟偏移 ${Math.round(this.skewSeconds)}s 后重试`)
          return this.requestAudioOnce(text, opts)
        }
      }
      // A failed first connect may be an IPv6 blackhole: retry over IPv4 once.
      if (err.retryFamily && err.retryFamily !== (this.family ?? 0)) {
        this.log(`连接失败，改用 IPv${err.retryFamily} 重试`)
        const family = err.retryFamily
        return this.requestAudioOnce(text, opts, family)
      }
      throw err
    })
  }

  private async requestAudioOnce(
    text: string,
    opts: EdgeSynthOptions,
    forceFamily?: 4 | 6
  ): Promise<Buffer> {
    const { url, headers } = this.buildHeaders(Date.now() / 1000)
    const started = Date.now()
    let client: WsClient | null = null
    let cancelled = false
    const cancel = (): void => {
      cancelled = true
      client?.end(new Error('已取消'))
    }
    this.inFlight.add(cancel)
    const ratePct = `+${Math.round((opts.rate - 1) * 100)}%`
    this.log(`开始合成（${Array.from(text).length} 字，voice=${opts.voice || DEFAULT_EDGE_VOICE}, rate=${opts.rate} -> prosody rate='${ratePct}'）`)
    try {
      client = await WsClient.connect(url, headers, this.log)
    } catch (err) {
      this.inFlight.delete(cancel)
      if (cancelled) throw new Error('已取消')
      // Remember which family failed so the retry can try the other one.
      if (!this.family && !forceFamily) {
        const e = err as Error & { retryFamily?: 4 | 6 }
        e.retryFamily = 4
      }
      this.log(`连接失败：${err instanceof Error ? err.message : String(err)}`)
      throw err
    }
    if (cancelled) {
      this.inFlight.delete(cancel)
      client.end()
      throw new Error('已取消')
    }
    if (forceFamily) this.family = forceFamily
    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = []
      let finished = false
      let firstAudioAt = 0
      let sawTurnStart = false
      const timer = setTimeout(() => {
        const detail = `已连接 ${Date.now() - started}ms，turn.start=${sawTurnStart}，收到音频帧 ${chunks.length} 个 / ${chunks.reduce((n, c) => n + c.length, 0)}B`
        finish(new Error(`Edge 语音合成超时（等待音频流 ${TURN_TIMEOUT_MS}ms：${detail}）`))
      }, TURN_TIMEOUT_MS)
      const finish = (err: Error | null): void => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        this.inFlight.delete(cancel)
        client.end()
        if (err) reject(err)
        else resolve(Buffer.concat(chunks))
      }
      client.onClose = (closeErr) => {
        const why = closeErr ? closeErr.message : '对端关闭'
        finish(new Error(`Edge 语音服务提前关闭连接（${why}；音频帧 ${chunks.length} 个）`))
      }
      client.onMessage = (opcode, payload) => {
        if (finished) return
        if (opcode === 0x1) {
          // Text messages carry turn boundaries and service errors alike.
          const text = payload.toString('utf8')
          const pathHeader = /Path:(\S+)/.exec(text)?.[1] ?? ''
          if (pathHeader && pathHeader !== 'turn.start') {
            this.log(`服务端消息 Path=${pathHeader}：${text.slice(0, 300)}`)
          }
          if (pathHeader === 'turn.end') {
            const bytes = chunks.reduce((n, c) => n + c.length, 0)
            this.log(`turn.end（${Date.now() - started}ms，音频 ${bytes}B）`)
            finish(null)
          }
          return
        }
        if (opcode !== 0x2) return
        if (payload.length < 2) return
        const hlen = payload.readUInt16BE(0)
        const head = payload.slice(2, 2 + hlen).toString('utf8')
        const pathHeader = /Path:(\S+)/.exec(head)?.[1] ?? ''
        if (pathHeader === 'audio') {
          const body = payload.slice(2 + hlen)
          if (body.length) {
            if (!firstAudioAt) {
              firstAudioAt = Date.now()
              this.log(`首帧音频到达（${firstAudioAt - started}ms）`)
            }
            chunks.push(body)
          }
        } else if (pathHeader === 'turn.start') {
          sawTurnStart = true
          this.log(`turn.start（${Date.now() - started}ms）`)
        } else if (pathHeader === 'turn.end') {
          const bytes = chunks.reduce((n, c) => n + c.length, 0)
          this.log(
            `turn.end（${Date.now() - started}ms，音频 ${bytes}B ≈ ${Math.round((bytes / 48000) * 1000) / 1000}s，首帧延迟 ${firstAudioAt ? firstAudioAt - started : '无'}ms）`
          )
          finish(null)
        }
      }
      if (client.isClosed()) {
        finish(new Error('Edge 语音服务连接中断'))
        return
      }
      const ts = jsDateString(new Date())
      const config =
        `X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
        JSON.stringify({
          context: {
            synthesis: {
              audio: {
                metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
                outputFormat: OUTPUT_FORMAT
              }
            }
          }
        })
      client.sendText(config)
      const lang = /^([a-zA-Z]{2,3}-[A-Za-z]{2,4})/.exec(opts.voice)?.[1] ?? 'en-US'
      const ssml =
        `X-RequestId:${crypto.randomBytes(16).toString('hex')}\r\n` +
        `Content-Type:application/ssml+xml\r\nX-Timestamp:${ts}\r\nPath:ssml\r\n\r\n` +
        `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${lang}'>` +
        `<voice name="${opts.voice}">` +
        `<prosody pitch='+0Hz' rate='${ratePct}' volume='+0%'>${escapeXml(text)}</prosody>` +
        `</voice></speak>`
      client.sendText(ssml)
    })
  }

  dispose(afterPlayback?: void | Promise<void>): Promise<void> {
    if (this.disposal) return this.disposal
    // A late network response cannot start a write once disposal begins.
    this.disposal = Promise.allSettled([afterPlayback, ...this.writes]).then(async () => {
      try {
        await fs.promises.rm(this.dir, { recursive: true, force: true, maxRetries: 3 })
      } catch (err) {
        this.log(`临时音频目录清理失败：${err instanceof Error ? err.message : String(err)}`)
      }
    })
    this.cache.clear()
    this.cancelPending()
    return this.disposal
  }
}

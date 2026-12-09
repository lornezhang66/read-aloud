// Pure markdown-cleaning and sentence-splitting for speech. No imports, so the
// sandboxed panel can share these types/logic safely with the worker.

import type { Sentence } from './protocol'

/** Longest allowed spoken sentence before it is split at clause separators. */
const MAX_SENTENCE_LENGTH = 80
/** Hard cap: a single sentence is truncated beyond this even without separators. */
const HARD_SENTENCE_CAP = 300
/** Safety cap on how many sentences a single reply may produce. */
const MAX_SENTENCES = 500
/** Minimum meaningful content length to start auto-read. */
export const MIN_PLAYABLE_LENGTH = 2

const CODE_PLACEHOLDER = '[已跳过代码块]'

/** True when the string contains at least one letter, digit or CJK character. */
function hasContent(s: string): boolean {
  return /[\p{L}\p{N}]/u.test(s)
}

function stripEmoji(s: string): string {
  // Emoji and pictographs read badly on most TTS engines; drop them.
  return s
    .replace(
      /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}\u{200D}]/gu,
      ''
    )
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

function cleanInline(md: string): string {
  let s = md
  // Images: keep the alt text only.
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => alt)
  // Reference-style links: [text][ref] -> text.
  s = s.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
  // Inline links: [text](url) -> text.
  s = s.replace(/\[([^\]]+)\]\(([^)]*)\)/g, (_m, text: string, href: string) => {
    // Link text that is itself a bare URL carries no extra information.
    if (/^(https?:\/\/|www\.)\S+$/i.test(text.trim()) || text.trim() === href.trim()) return '链接'
    return text
  })
  // Bare long URLs (leaving whitespace around them intact).
  s = s.replace(/(^|[\s(])((?:https?:\/\/|file:\/\/|www\.)[^\s<>()]+(?:\([^\s()]*\)[^\s()]*)?)/gi, (_m, pre: string) => `${pre}链接`)
  // Inline code: keep the code itself, drop backticks.
  s = s.replace(/`([^`]*)`/g, '$1')
  // Bold / strikethrough / italic markers.
  s = s.replace(/(\*\*\*|___)(.+?)\1/g, '$2')
  s = s.replace(/(\*\*|__)(.+?)\1/g, '$2')
  s = s.replace(/~~(.+?)~~/g, '$1')
  s = s.replace(/(^|[\s(（"“])\*([^*\s][^*]*)\*/g, '$1$2')
  s = s.replace(/(^|[\s(（"“])_([^_\s][^_]*)_/g, '$1$2')
  // Footnote markers and stray brackets like [1].
  s = s.replace(/\[\^\]\([^)]*\)/g, '')
  s = s.replace(/\[\^?[0-9]{1,3}\]/g, '')
  // Stray HTML tags.
  s = s.replace(/<[^<>\n]{1,120}>/g, '')
  // Inline math delimiters.
  s = s.replace(/\${1,2}([^$\n]{1,80})\${1,2}/g, '$1')
  // Collapse runs of whitespace.
  s = s.replace(/[ \t]{2,}/g, ' ')
  return stripEmoji(s.trim())
}

/** Rows of a markdown table become a readable line; separator rows are dropped. */
function isTableSeparator(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.startsWith('|') && !trimmed.includes('|')) return false
  const cells = trimmed.replace(/^\||\|$/g, '').split('|')
  return cells.length > 1 && cells.every((c) => /^\s*:?-{2,}:?\s*$/.test(c))
}

function tableRowToText(line: string): string {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim())
    .filter(Boolean)
    .join('，')
}

interface Block {
  kind: 'text' | 'code'
  /** For code blocks: the language tag on the fence line, if any. */
  lang?: string
  lines: string[]
}

/** Split the source into code-fence blocks and ordinary text blocks. */
function toBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let current: Block | null = null
  let fence: string | null = null

  const pushText = () => {
    if (current && current.kind === 'text' && current.lines.length) blocks.push(current)
    current = null
  }

  for (const line of lines) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})\s*(\S*)\s*$/.exec(line)
    if (fenceMatch && !fence) {
      // Opening fence: remember its marker so ~~~ can close only ~~~.
      fence = fenceMatch[1]
      pushText()
      blocks.push({ kind: 'code', lang: fenceMatch[2] || '', lines: [] })
      continue
    }
    if (fence && fenceMatch && fenceMatch[1].charAt(0) === fence.charAt(0) && fenceMatch[1].length >= fence.length) {
      // Closing fence.
      fence = null
      continue
    }
    if (fence) {
      blocks[blocks.length - 1].lines.push(line)
      continue
    }
    if (!current) current = { kind: 'text', lines: [] }
    current.lines.push(line)
  }
  // An unclosed fence simply ends at EOF.
  pushText()
  return blocks
}

/**
 * Split one cleaned paragraph into readable sentences.
 * Primary boundaries: CJK 。！？!?；;, line ends, then Latin .!?… guarded so
 * decimals and abbreviations ("e.g.", "Dr.") do not break.
 */
function splitParagraph(paragraph: string): string[] {
  const out: string[] = []
  let current = ''
  const chars = Array.from(paragraph)

  const flush = () => {
    const piece = current.trim()
    current = ''
    if (piece && hasContent(piece)) out.push(piece)
  }

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]
    current += ch
    if (ch === '\n') {
      flush()
      continue
    }
    if ('。！？!?；;'.includes(ch)) {
      // Swallow a closing quote/paren directly after the terminator.
      const next = chars[i + 1]
      if (next && '）)”"\'」』】'.includes(next)) {
        current += next
        i++
      }
      flush()
      continue
    }
    if (ch === '.' || ch === '!' || ch === '?' || ch === '…') {
      // Latin terminators: require whitespace after, and guard abbreviations
      // and decimals by checking the token before the period.
      const next = chars[i + 1]
      if (next && next !== ' ' && next !== '\t' && next !== '\n') continue
      const token = /([A-Za-z0-9]+)$/.exec(current.trimEnd())
      const before = token ? token[1] : ''
      if (before.length >= 1 && before.length <= 3 && /^[A-Za-z]+$/.test(before) && ch === '.') {
        // "e.g.", "Dr.", "U.S." — skip unless sentence ends here anyway.
        if (i + 1 < chars.length && chars[i + 1] !== '\n') continue
      }
      // A digit before '.' is a decimal/list only when not followed by space.
      flush()
      continue
    }
  }
  flush()
  return out
}

/** Break over-long sentences at clause separators, closest to the middle first. */
function splitLongSentence(sentence: string): string[] {
  if (Array.from(sentence).length <= MAX_SENTENCE_LENGTH) return [sentence]
  const separators = '，、,;：（）()—…'
  const results: string[] = []
  const queue: string[] = [sentence]
  while (queue.length) {
    const piece = queue.shift() as string
    if (Array.from(piece).length <= MAX_SENTENCE_LENGTH || !hasContent(piece)) {
      if (hasContent(piece)) results.push(piece.trim())
      continue
    }
    const chars = Array.from(piece)
    const mid = Math.floor(chars.length / 2)
    let cut = -1
    for (let radius = 0; radius < chars.length; radius++) {
      for (const dir of [-1, 1]) {
        const idx = mid + dir * radius
        if (idx <= 0 || idx >= chars.length) continue
        if (separators.includes(chars[idx])) {
          cut = idx
          break
        }
      }
      if (cut >= 0) break
    }
    if (cut < 0) {
      // No separators left: hard-cap the piece.
      let rest = piece
      while (Array.from(rest).length > HARD_SENTENCE_CAP) {
        const charsRest = Array.from(rest)
        results.push(charsRest.slice(0, HARD_SENTENCE_CAP).join(''))
        rest = charsRest.slice(HARD_SENTENCE_CAP).join('')
      }
      if (hasContent(rest)) results.push(rest)
      continue
    }
    const left = chars.slice(0, cut + 1).join('')
    const right = chars.slice(cut + 1).join('')
    queue.unshift(right)
    queue.unshift(left)
  }
  return results
}

export interface PrepareOptions {
  skipCodeBlocks: boolean
}

/** Fold small speech fragments into the next substantial item, without crossing code. */
function mergeShortFragments(sentences: Sentence[]): Sentence[] {
  for (let i = sentences.length - 2; i >= 0; i--) {
    const current = sentences[i]
    const next = sentences[i + 1]
    if (current.kind !== 'text' || next.kind !== 'text') continue
    const a = Array.from(current.text).length
    const b = Array.from(next.text).length
    if (a <= 11 && b >= 12 && a + b <= MAX_SENTENCE_LENGTH) {
      next.text = `${current.text} ${next.text}`
      sentences.splice(i, 1)
    }
  }
  return sentences
}

/**
 * Turn an AI reply (markdown) into a list of readable items:
 * cleaned sentences plus one placeholder item per skipped code block.
 */
export function prepareSentences(source: string, options: PrepareOptions): Sentence[] {
  const sentences: Sentence[] = []
  for (const block of toBlocks(source)) {
    if (block.kind === 'code') {
      const lineCount = block.lines.length
      if (options.skipCodeBlocks) {
        sentences.push({
          kind: 'code',
          text: '',
          info: `${block.lang ? `${block.lang} · ` : ''}${lineCount} 行代码`
        })
      } else {
        // Read the code as plain text without markdown cleaning noise.
        const spoken = block.lines.map((l) => l.replace(/^\s+|\s+$/g, '')).join('。')
        for (const piece of splitParagraph(spoken)) {
          for (const s of splitLongSentence(piece)) sentences.push({ kind: 'text', text: s })
        }
      }
      continue
    }
    // Plain markdown text: clean line-level noise first.
    const cleanedLines: string[] = []
    for (const raw of block.lines) {
      let line = raw
      const heading = /^\s{0,3}(#{1,6})\s+(.*?)(\s+#{0,6})?\s*$/.exec(line)
      if (heading) {
        line = heading[2]
      } else {
        line = line.replace(/^\s{0,3}>\s?/, '') // blockquote
        line = line.replace(/^(\s*)([-*+]|\d{1,3}[.)])\s+/, '$1') // list markers
        if (/^\s{0,3}([-*_])\s*(\1\s*){2,}$/.test(line)) continue // horizontal rule
        if (isTableSeparator(line)) continue
        if (line.trim().startsWith('|')) {
          line = tableRowToText(line)
        }
        // Math blocks ($$...$$) are read like code content: strip delimiters.
        line = line.replace(/\$\$([^$]*)\$\$/g, '$1')
      }
      cleanedLines.push(line)
    }
    const cleaned = cleanInline(cleanedLines.join('\n'))
    for (const piece of splitParagraph(cleaned)) {
      for (const s of splitLongSentence(piece)) {
        if (sentences.length >= MAX_SENTENCES) return mergeShortFragments(sentences)
        sentences.push({ kind: 'text', text: Array.from(s).slice(0, HARD_SENTENCE_CAP).join('') })
      }
    }
  }
  return mergeShortFragments(sentences)
}

/** True when the cleaned text is long enough to be worth reading aloud. */
export function isPlayable(source: string): boolean {
  return Array.from(source.trim()).length >= MIN_PLAYABLE_LENGTH && hasContent(source)
}

export { CODE_PLACEHOLDER, MAX_SENTENCES }

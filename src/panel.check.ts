// Check scenarios: each renders the panel with the real worker on a fresh host.
import { defineCheck } from 'orca/testing'

// Check must never spawn OS processes or hit the network: use the silent fake
// engine and disable the clipboard poll for these scenario runs.
process.env.READ_ALOUD_ENGINE = 'fake'
process.env.READ_ALOUD_POLL_MS = '0'

const SAMPLE = [
  '# 朗读示例',
  '',
  '这是第一句话，用来验证逐句高亮。这是第二句话。',
  '',
  '```ts',
  'const answer = 42',
  'const greeting = "hello"',
  '```',
  '',
  '- 列表项也会被念出来',
  '> 引用同样支持',
  '',
  '最后一句以句号结束。'
].join('\n')

export default defineCheck({
  fresh: {
    settings: { autoReadOnCopy: false }
  },
  loaded: {
    settings: { autoReadOnCopy: false, rate: 1.25 },
    storage: { content: { text: SAMPLE, savedAt: 1700000000000 } }
  }
})

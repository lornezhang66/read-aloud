// Read Aloud sidebar panel (Orca components runtime: no DOM, state in atoms).
// Renders status, controls and the sentence-by-sentence reading list; every
// actual behavior lives in the worker behind plugin.request.

import {
  atom,
  Badge,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  List,
  ListItem,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  type PanelContext
} from 'orca'
import type { ReadAloudState, VoiceOption } from './protocol'
import { CODE_PLACEHOLDER } from './text'

const state = atom<ReadAloudState | null>(null)
const voices = atom<VoiceOption[]>([])
/** Collapsible 更多设置: controlled so re-renders never reset it. */
const moreOpen = atom(false)

const RATE_OPTIONS = [
  { value: '1', label: '1.0x' },
  { value: '1.25', label: '1.25x' },
  { value: '1.5', label: '1.5x' },
  { value: '1.75', label: '1.75x' },
  { value: '2', label: '2.0x' }
]

const ENGINE_OPTIONS = [
  { value: 'auto', label: '自动' },
  { value: 'edge', label: 'Edge 在线' },
  { value: 'system', label: '系统离线' }
]

/** Sentinel for "engine default voice" (the stored value is the empty string). */
const VOICE_DEFAULT = '__default__'

async function refreshVoices(): Promise<void> {
  try {
    const answer = await plugin.request('voices.list')
    set(voices, answer.voices)
  } catch {
    set(voices, [])
  }
}

async function patchSettings(patch: Record<string, unknown>): Promise<void> {
  const answer = await plugin.request('settings.update', { patch })
  set(state, answer.state)
  void refreshVoices()
}

function statusText(st: ReadAloudState): string {
  if (st.status === 'playing') return `朗读中 ${st.index + 1}/${st.total}`
  if (st.status === 'paused') return `已暂停 ${st.index + 1}/${st.total}`
  return '待机'
}

function statusTone(st: ReadAloudState): 'neutral' | 'accent' | 'warning' {
  if (st.status === 'playing') return 'accent'
  if (st.status === 'paused') return 'warning'
  return 'neutral'
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('state.changed', ({ state: next }) => {
      set(state, next)
    })
  )
  void plugin
    .request('state.get')
    .then((answer) => set(state, answer.state))
    .catch(() => {})
  void refreshVoices()
}

function controls(st: ReadAloudState) {
  const playing = st.status === 'playing'
  return (
    <Stack gap="sm">
      {/* Row 1: primary actions left, status right, one aligned baseline. */}
      <Row justify="between" align="center" gap="sm">
        <Row gap="xs" align="center">
          <Button
            variant="solid"
            icon={playing ? 'pause' : 'play'}
            onPress={() => void plugin.request('playback.toggle').then((a) => set(state, a.state))}
          >
            {playing ? '暂停' : '播放'}
          </Button>
          <Button
            variant="outline"
            icon="stop"
            disabled={st.status === 'idle'}
            onPress={() => void plugin.request('playback.stop').then((a) => set(state, a.state))}
          >
            停止
          </Button>
          <Button
            variant="outline"
            icon="copy"
            onPress={() => void plugin.request('clipboard.play').then((a) => set(state, a.state))}
          >
            读剪贴板
          </Button>
        </Row>
        <Badge tone={statusTone(st)}>{statusText(st)}</Badge>
      </Row>
      {/* Row 2: the two high-frequency settings, bottoms aligned. */}
      <Row justify="between" align="end" gap="sm">
        <Select
          label="语速"
          value={String(st.rate)}
          options={[...RATE_OPTIONS]}
          onChange={(value) => void patchSettings({ rate: Number(value) })}
        />
        <Switch
          label="复制自动开读"
          checked={st.autoReadOnCopy}
          onChange={(checked) => void patchSettings({ autoReadOnCopy: checked })}
        />
      </Row>
    </Stack>
  )
}

function sentenceList(st: ReadAloudState) {
  const items = st.sentences.map((sentence, i) => {
    if (sentence.kind === 'code') {
      return (
        <ListItem icon="code" disabled title={CODE_PLACEHOLDER} description={sentence.info ?? '代码块不朗读'} />
      )
    }
    const current = st.status !== 'idle' && i === st.index
    return (
      <ListItem
        current={current}
        title={sentence.text}
        onPress={() => void plugin.request('playback.start', { index: i }).then((a) => set(state, a.state))}
      />
    )
  })
  return <List label="朗读内容">{items}</List>
}

export default function Panel() {
  const st = read(state)
  if (!st) {
    return (
      <Stack gap="md">
        <Spinner label="正在连接 Read Aloud" />
      </Stack>
    )
  }
  return (
    <Stack gap="md">
      {controls(st)}
      {st.engineLabel ? (
        <Text muted size="xs">
          当前引擎：{st.engineLabel}
        </Text>
      ) : null}
      {st.notice ? <Callout tone="accent" icon="info">{st.notice}</Callout> : null}
      {st.error ? <Callout tone="danger">{st.error}</Callout> : null}
      <Separator />
      {st.sentences.length === 0 ? (
        <EmptyState
          icon="book"
          title="还没有可朗读的内容"
          description="点聊天回复气泡的复制图标，或按 Alt+R 读取剪贴板开始朗读；复制新文本后会自动开读。"
        />
      ) : (
        sentenceList(st)
      )}
      {st.sentences.length > 0 ? (
        <Text muted size="xs">
          点击任意一句可从该句开始朗读
        </Text>
      ) : null}
      <Collapsible
        title="更多设置"
        description="引擎、音色与代码块朗读"
        open={read(moreOpen)}
        onChange={(open) => set(moreOpen, open)}
      >
        <Stack gap="sm">
          <Select
            label="引擎"
            value={st.engine}
            options={[...ENGINE_OPTIONS]}
            onChange={(value) => void patchSettings({ engine: value })}
          />
          <Select
            label="音色"
            value={st.voice || VOICE_DEFAULT}
            placeholder="引擎默认音色"
            options={[
              { value: VOICE_DEFAULT, label: '引擎默认音色' },
              ...read(voices)
                .filter((v) => v.id)
                .map((v) => ({ value: v.id, label: v.label }))
            ]}
            onChange={(value) => void patchSettings({ voice: value === VOICE_DEFAULT ? '' : value })}
          />
          <Switch
            label="跳过代码块"
            checked={st.skipCodeBlocks}
            onChange={(checked) => void patchSettings({ skipCodeBlocks: checked })}
          />
        </Stack>
      </Collapsible>
    </Stack>
  )
}

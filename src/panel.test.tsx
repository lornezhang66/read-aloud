// Panel rendering/interaction tests with a stand-in worker.
import { assert, describe, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { ReadAloudState } from './protocol'

const LOADED_STATE: ReadAloudState = {
  status: 'playing',
  index: 1,
  total: 3,
  sentences: [
    { kind: 'text', text: '第一句。' },
    { kind: 'code', text: '', info: 'ts · 2 行代码' },
    { kind: 'text', text: '第三句。' }
  ],
  engine: 'auto',
  engineActive: 'edge',
  engineLabel: 'Edge 神经语音（晓晓（中文女声））',
  rate: 1.25,
  voice: '',
  autoReadOnCopy: true,
  skipCodeBlocks: true,
  error: null,
  notice: null
}

function hostWithState(state: ReadAloudState = LOADED_STATE, overrides: Record<string, unknown> = {}) {
  const requests: Record<string, unknown> = {
    'state.get': () => ({ state }),
    'voices.list': () => ({
      engineActive: state.engineActive,
      voices: [
        { id: '', label: '引擎默认音色' },
        { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓（中文女声）' }
      ]
    }),
    'settings.update': ({ patch }: { patch: Partial<ReadAloudState> }) => ({ state: { ...state, ...patch } }),
    'playback.toggle': () => ({
      state: { ...state, status: state.status === 'playing' ? ('paused' as const) : ('playing' as const) }
    }),
    'playback.stop': () => ({ state: { ...state, status: 'idle' as const, index: 0 } }),
    'playback.start': ({ index }: { index: number }) => ({ state: { ...state, status: 'playing' as const, index } }),
    'clipboard.play': () => ({ state: { ...state, status: 'playing' as const, index: 0 }, textLength: 5 }),
    ...overrides
  }
  return mockHost({ requests })
}

describe('empty state', () => {
  test('shows usage hint when nothing was read yet', async () => {
    const EMPTY: ReadAloudState = {
      ...LOADED_STATE,
      status: 'idle',
      index: 0,
      total: 0,
      sentences: [],
      engineLabel: ''
    }
    const host = hostWithState(EMPTY)
    const view = await mount(panel, { host })
    const empty = view.find({ type: 'EmptyState' })
    assert.notEqual(empty, null)
    assert.equal((empty as unknown as { props?: { title?: string } }).props?.title, '还没有可朗读的内容')
    assert.deepEqual(view.errors, [])
    await view.unmount()
  })
})

describe('loaded state', () => {
  test('renders badge, sentences and current highlight', async () => {
    const host = hostWithState()
    const view = await mount(panel, { host })
    assert.equal(view.find({ role: 'status' })?.text, '朗读中 2/3')
    assert.notEqual(view.find({ text: '第一句。' }), null)
    // Disabled items (the code placeholder) are excluded from find(); read the tree.
    const treeJson = JSON.stringify(view.tree())
    assert.equal(treeJson.includes('[已跳过代码块]'), true)
    assert.equal(treeJson.includes('ts · 2 行代码'), true)
    // The label renders as combined text children; search the drawn tree.
    assert.equal(treeJson.includes('Edge 神经语音（晓晓（中文女声））'), true)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    await view.unmount()
  })

  test('clicking a sentence starts playback from it', async () => {
    let startedWith: number | null = null
    const host = hostWithState(LOADED_STATE, {
      'playback.start': ({ index }: { index: number }) => {
        startedWith = index
        return { state: { ...LOADED_STATE, index } }
      }
    })
    const view = await mount(panel, { host })
    await view.press({ text: '第三句。' })
    assert.equal(startedWith, 2)
    await view.unmount()
  })

  test('play/pause and stop buttons talk to the worker', async () => {
    let toggles = 0
    let stops = 0
    const host = hostWithState(LOADED_STATE, {
      'playback.toggle': () => {
        toggles += 1
        return { state: { ...LOADED_STATE, status: 'paused' } }
      },
      'playback.stop': () => {
        stops += 1
        return { state: { ...LOADED_STATE, status: 'idle', index: 0 } }
      }
    })
    const view = await mount(panel, { host })
    await view.press({ text: '暂停' })
    assert.equal(toggles, 1)
    assert.equal(view.find({ role: 'status' })?.text, '已暂停 2/3')
    await view.press({ text: '停止' })
    assert.equal(stops, 1)
    assert.equal(view.find({ role: 'status' })?.text, '待机')
    await view.unmount()
  })

  test('rate and engine selects send settings patches', async () => {
    const patches: unknown[] = []
    const host = hostWithState(LOADED_STATE, {
      'settings.update': ({ patch }: { patch: unknown }) => {
        patches.push(patch)
        return { state: { ...LOADED_STATE } }
      }
    })
    const view = await mount(panel, { host })
    await view.select({ label: '语速' }, '1.5')
    await view.toggle({ type: 'Collapsible' })
    await view.select({ label: '引擎' }, 'system')
    assert.deepEqual(patches, [{ rate: 1.5 }, { engine: 'system' }])
    await view.unmount()
  })

  test('switches toggle auto-read and code skipping', async () => {
    const patches: unknown[] = []
    const host = hostWithState(LOADED_STATE, {
      'settings.update': ({ patch }: { patch: unknown }) => {
        patches.push(patch)
        return { state: { ...LOADED_STATE, ...(patch as object) } }
      }
    })
    const view = await mount(panel, { host })
    await view.toggle({ label: '复制自动开读' })
    await view.toggle({ type: 'Collapsible' })
    await view.toggle({ label: '跳过代码块' })
    assert.deepEqual(patches, [{ autoReadOnCopy: false }, { skipCodeBlocks: false }])
    await view.unmount()
  })

  test('worker state posts update the badge live', async () => {
    let starts = 0
    let stops = 0
    const host = hostWithState(LOADED_STATE, {
      'playback.start': () => { starts += 1; return { state: LOADED_STATE } },
      'playback.stop': () => { stops += 1; return { state: LOADED_STATE } }
    })
    const view = await mount(panel, { host })
    await view.post('state.changed', {
      state: { ...LOADED_STATE, status: 'playing', index: 2 }
    })
    assert.equal(view.find({ role: 'status' })?.text, '朗读中 3/3')
    assert.equal(starts, 0)
    assert.equal(stops, 0)
    await view.unmount()
  })

  test('voice select offers worker-provided voices', async () => {
    const patches: unknown[] = []
    const host = hostWithState(LOADED_STATE, {
      'settings.update': ({ patch }: { patch: unknown }) => {
        patches.push(patch)
        return { state: { ...LOADED_STATE } }
      }
    })
    const view = await mount(panel, { host })
    await view.toggle({ type: 'Collapsible' })
    await view.select({ label: '音色' }, 'zh-CN-XiaoxiaoNeural')
    assert.deepEqual(patches, [{ voice: 'zh-CN-XiaoxiaoNeural' }])
    await view.unmount()
  })

  test('error callout renders worker errors', async () => {
    const host = hostWithState({ ...LOADED_STATE, error: 'Edge 语音不可用（超时），已切换到系统离线语音' })
    const view = await mount(panel, { host })
    assert.notEqual(view.find({ text: 'Edge 语音不可用（超时），已切换到系统离线语音' }), null)
    await view.unmount()
  })

  test('fallback notice renders as non-blocking info callout', async () => {
    const host = hostWithState({ ...LOADED_STATE, notice: 'Edge 语音超时/失败，已自动切换到系统离线语音' })
    const view = await mount(panel, { host })
    assert.notEqual(view.find({ text: 'Edge 语音超时/失败，已自动切换到系统离线语音' }), null)
    await view.unmount()
  })

  test('renders without warnings from unknown props', async () => {
    const host = hostWithState()
    const view = await mount(panel, { host })
    assert.deepEqual(view.warnings, [])
    await view.unmount()
  })
})

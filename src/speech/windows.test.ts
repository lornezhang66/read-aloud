// Hermetic tests for the resident-player protocol state machine.
import { assert, describe, test } from 'orca/testing'
import { MciProtocol, WindowsMp3Player } from './windows'

test('STOP during resident host startup cancels the pending PLAY', async () => {
  const logs: string[] = []
  const player = new WindowsMp3Player((m) => logs.push(m))
  let release!: () => void
  const ready = new Promise<void>((resolve) => { release = resolve })
  Object.defineProperty(player, 'ensureHost', { value: async () => { await ready } })
  const outcome = player.play('old.mp3')
  player.stop()
  release()
  assert.equal(await outcome, 'interrupted')
  assert.equal(logs.some((m) => m.includes('MCI PLAY')), false)
  player.dispose()
})

describe('MciProtocol', () => {
  test('play sends PLAY and settles on host done', async () => {
    const sent: Array<Record<string, unknown>> = []
    const p = new MciProtocol((m) => sent.push(m))
    const outcome = p.play('a.mp3')
    assert.deepEqual(sent[0], { cmd: 'play', id: 'p1', file: 'a.mp3' })
    p.onLine(JSON.stringify({ event: 'done', id: 'p1' }))
    assert.equal(await outcome, 'done')
  })

  test('stop sends STOP and interrupted settles the play', async () => {
    const sent: Array<Record<string, unknown>> = []
    const p = new MciProtocol((m) => sent.push(m))
    const outcome = p.play('a.mp3')
    p.stop()
    assert.deepEqual(sent[1], { cmd: 'stop', id: 'p1' })
    p.onLine(JSON.stringify({ event: 'interrupted', id: 'p1' }))
    assert.equal(await outcome, 'interrupted')
  })

  test('second play auto-stops the first and both settle correctly', async () => {
    const sent: Array<Record<string, unknown>> = []
    const p = new MciProtocol((m) => sent.push(m))
    const first = p.play('a.mp3')
    const second = p.play('b.mp3')
    assert.deepEqual(sent[1], { cmd: 'stop', id: 'p1' })
    assert.deepEqual(sent[2], { cmd: 'play', id: 'p2', file: 'b.mp3' })
    p.onLine(JSON.stringify({ event: 'interrupted', id: 'p1' }))
    assert.equal(await first, 'interrupted')
    p.onLine(JSON.stringify({ event: 'done', id: 'p2' }))
    assert.equal(await second, 'done')
  })

  test('late old-job replies cannot settle a newer playback', async () => {
    const sent: Array<Record<string, unknown>> = []
    const logs: string[] = []
    const p = new MciProtocol((m) => sent.push(m), (m) => logs.push(m))
    const first = p.play('a.mp3')
    p.onLine(JSON.stringify({ event: 'done', id: 'p1' }))
    assert.equal(await first, 'done')
    const second = p.play('b.mp3')
    p.onLine(JSON.stringify({ event: 'interrupted', id: 'p1' }))
    assert.equal(logs.some((m) => m.includes('忽略过期回包 job=p1')), true)
    p.stop()
    assert.deepEqual(sent[sent.length - 1], { cmd: 'stop', id: 'p2' })
    p.onLine(JSON.stringify({ event: 'done', id: 'p2' }))
    assert.equal(await second, 'done')
  })

  test('host exit settles the playing sentence as interrupted', async () => {
    const sent: Array<Record<string, unknown>> = []
    const p = new MciProtocol((m) => sent.push(m))
    const outcome = p.play('a.mp3')
    p.onHostExit()
    assert.equal(await outcome, 'interrupted')
  })

  test('host error event rejects the play', async () => {
    const sent: Array<Record<string, unknown>> = []
    const p = new MciProtocol((m) => sent.push(m))
    const outcome = p.play('a.mp3')
    p.onLine(JSON.stringify({ event: 'error', id: 'p1', message: 'MCI open failed: 296' }))
    await assert.rejects(outcome, /MCI open failed/)
  })
})

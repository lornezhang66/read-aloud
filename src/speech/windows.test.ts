// Hermetic tests for the resident-player protocol state machine.
import { assert, describe, test } from 'orca/testing'
import { MciProtocol } from './windows'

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
    assert.deepEqual(sent[1], { cmd: 'stop' })
    p.onLine(JSON.stringify({ event: 'interrupted', id: 'p1' }))
    assert.equal(await outcome, 'interrupted')
  })

  test('second play auto-stops the first and both settle correctly', async () => {
    const sent: Array<Record<string, unknown>> = []
    const p = new MciProtocol((m) => sent.push(m))
    const first = p.play('a.mp3')
    const second = p.play('b.mp3')
    assert.deepEqual(sent[1], { cmd: 'stop' })
    assert.deepEqual(sent[2], { cmd: 'play', id: 'p2', file: 'b.mp3' })
    p.onLine(JSON.stringify({ event: 'interrupted', id: 'p1' }))
    assert.equal(await first, 'interrupted')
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

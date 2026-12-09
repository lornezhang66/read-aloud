import { assert, test } from 'orca/testing'
import { EdgeSpeaker } from './index'
import type { EdgeSynthesizer } from './edge'
import type { WindowsMp3Player } from './windows'

test('stopping during Edge synthesis prevents stale audio from playing over the next sentence', async () => {
  let release!: (file: string) => void
  const firstFile = new Promise<string>((resolve) => { release = resolve })
  const played: string[] = []
  let calls = 0
  const synth = {
    synthesize: () => ++calls === 1 ? firstFile : Promise.resolve('new.mp3'),
    dispose: () => {}
  } as unknown as EdgeSynthesizer
  const player = {
    play: async (file: string) => { played.push(file); return 'done' as const },
    stop: () => {},
    dispose: () => {}
  } as unknown as WindowsMp3Player
  const speaker = new EdgeSpeaker(() => {}, synth, player)
  const old = speaker.speak('旧句', { rate: 1.75, voice: '' })
  speaker.stop()
  const next = speaker.speak('新句', { rate: 1.75, voice: '' })
  release('old.mp3')
  assert.equal(await old, 'interrupted')
  assert.equal(await next, 'done')
  assert.deepEqual(played, ['new.mp3'])
})

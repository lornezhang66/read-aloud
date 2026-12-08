// Cache-name rules: audio files must never be reused across rates/voices.
import { assert, describe, test } from 'orca/testing'
import { edgeCacheName } from './edge'

describe('edgeCacheName', () => {
  test('same text+voice+rate is stable', () => {
    assert.equal(edgeCacheName('甲', 'v', 1), edgeCacheName('甲', 'v', 1))
  })

  test('different rates produce different files', () => {
    assert.notEqual(edgeCacheName('甲', 'v', 1), edgeCacheName('甲', 'v', 1.5))
    assert.notEqual(edgeCacheName('甲', 'v', 1.5), edgeCacheName('甲', 'v', 1.75))
  })

  test('different voices produce different files', () => {
    assert.notEqual(edgeCacheName('甲', 'zh-CN-XiaoxiaoNeural', 1), edgeCacheName('甲', 'zh-CN-YunxiNeural', 1))
  })

  test('name carries the rate marker for log verifiability', () => {
    assert.match(edgeCacheName('甲', 'v', 1.5), /-r1\.5\.mp3$/)
  })
})

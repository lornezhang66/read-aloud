// Guards the Sec-MS-GEC v2 port: fixed-timestamp vectors produced by the
// reference implementation (edge-tts drm.py). Any drift in the obfuscated
// hash port fails here instead of as a live-service 403/close.
import { assert, describe, test } from 'orca/testing'
import { generateSecMsGecV2 } from './drm'

const VECTORS: Array<[number, string]> = [
  [1765130400, 'EC9A455027C40CC2-2D54930C9C3FFDECBA2FCC324746DBB5CA65239E411861CCEE6ADA937A35012B'],
  [1765140480, '80F87D9D817D25F1-649582AE95471448D31C2977358FC41FE931033A3B6DA5D000D524EC4BC09D8C'],
  [1765152000.7, '2B8BD0C60B121099-9295B625704A6B3832D755B940A6486EA11CF955B009D170C22BFEF6F3A4BF60'],
  [1700000000, '2CD23A2CA0B2595A-F3C846C370E05F9CC83ACC5F995C5F5D87A4D0F14CE8936A0F902E64099E38A2']
]

describe('Sec-MS-GEC v2 token', () => {
  for (const [ts, expected] of VECTORS) {
    test(`matches the reference vector at ${ts}`, () => {
      assert.equal(generateSecMsGecV2(ts), expected)
    })
  }
})

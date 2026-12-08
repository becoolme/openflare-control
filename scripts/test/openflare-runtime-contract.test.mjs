import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  parseRuntimeCapabilities,
  parseRuntimeNumericConstants,
} from '../lib/openflare-runtime-contract.mjs'

describe('runtime contract source parser', () => {
  it('resolves numeric constants, references and private constants', () => {
    const constants = parseRuntimeNumericConstants(`
      pub const MAX_A: usize = 8 * 1024;
      const MAX_B: u32 = 256;
      pub const MAX_C: usize = MAX_B + 1;
      pub const MAX_D: u64 = 1_000_000;
      fn ignored() { let MAX_E: usize = 3; }
    `)
    assert.equal(constants.get('MAX_A'), 8192)
    assert.equal(constants.get('MAX_B'), 256)
    assert.equal(constants.get('MAX_C'), 257)
    assert.equal(constants.get('MAX_D'), 1_000_000)
    assert.equal(constants.has('MAX_E'), false)
  })

  it('reads camelCase AckCapabilities fields including non-booleans', () => {
    const fields = parseRuntimeCapabilities(`
      #[derive(Default)]
      #[serde(rename_all = "camelCase")]
      pub struct AckCapabilities {
          /// doc comment
          pub cron: bool,
          #[serde(default, skip_serializing_if = "std::ops::Not::not")]
          pub service_props: bool,
          pub standalone_containers_public_tcp: Option<PublicTcpCapability>,
      }
    `)
    assert.deepEqual(fields, [
      { name: 'cron', boolean: true },
      { name: 'serviceProps', boolean: true },
      { name: 'standaloneContainersPublicTcp', boolean: false },
    ])
  })

  it('rejects a struct that drops camelCase renaming', () => {
    assert.throws(
      () =>
        parseRuntimeCapabilities(`
          pub struct AckCapabilities {
              pub cron: bool,
          }
        `),
      /camelCase/
    )
  })
})

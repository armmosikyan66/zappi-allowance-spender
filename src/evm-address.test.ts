import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  deriveSpenderEvmAddress,
  deriveSpenderEvmKey,
} from './evm-address.js'

const HARDHAT_MNEMONIC =
  'test test test test test test test test test test test junk'
const HARDHAT_ADDRESS = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'

describe('deriveSpenderEvmAddress', () => {
  it('matches the BIP-44 Hardhat vector and stays deterministic', () => {
    assert.equal(deriveSpenderEvmAddress(HARDHAT_MNEMONIC), HARDHAT_ADDRESS)
    assert.equal(
      deriveSpenderEvmAddress(HARDHAT_MNEMONIC),
      deriveSpenderEvmAddress(HARDHAT_MNEMONIC),
    )
  })

  it('changes when the sealed seed changes', () => {
    const other =
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
    assert.notEqual(
      deriveSpenderEvmAddress(HARDHAT_MNEMONIC),
      deriveSpenderEvmAddress(other),
    )
  })

  it('does not include the private key in the public address', () => {
    const derived = deriveSpenderEvmKey(HARDHAT_MNEMONIC)
    try {
      assert.equal(derived.address, HARDHAT_ADDRESS)
      assert.equal(derived.address.includes(Buffer.from(derived.privateKey).toString('hex')), false)
    } finally {
      derived.privateKey.fill(0)
    }
  })

  it('refuses a phrase that is not a mnemonic', () => {
    assert.throws(
      () => deriveSpenderEvmAddress('local spender seal test'),
      /valid mnemonic/,
    )
  })
})

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ALLOWANCE_SELECTOR,
  BALANCE_OF_SELECTOR,
  TRANSFER_FROM_SELECTOR,
  decodeUint256,
  encodeAllowance,
  encodeBalanceOf,
  encodeTransferFrom,
} from './evm-abi.js'

const OWNER = '0x1111111111111111111111111111111111111111'
const RECIPIENT = '0x2222222222222222222222222222222222222222'
const SPENDER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'

describe('evm abi', () => {
  it('encodes transferFrom with the canonical selector and padded args', () => {
    assert.equal(TRANSFER_FROM_SELECTOR, '0x23b872dd')
    const data = encodeTransferFrom(OWNER, RECIPIENT, 10_000n)
    assert.equal(
      data,
      '0x23b872dd' +
        '0000000000000000000000001111111111111111111111111111111111111111' +
        '0000000000000000000000002222222222222222222222222222222222222222' +
        '0000000000000000000000000000000000000000000000000000000000002710',
    )
  })

  it('encodes allowance and balanceOf reads', () => {
    assert.equal(ALLOWANCE_SELECTOR, '0xdd62ed3e')
    assert.equal(BALANCE_OF_SELECTOR, '0x70a08231')
    assert.equal(
      encodeAllowance(OWNER, SPENDER),
      '0xdd62ed3e' +
        '0000000000000000000000001111111111111111111111111111111111111111' +
        '000000000000000000000000f39fd6e51aad88f6f4ce6ab8827279cfffb92266',
    )
    assert.equal(
      encodeBalanceOf(OWNER),
      '0x70a08231' +
        '0000000000000000000000001111111111111111111111111111111111111111',
    )
  })

  it('refuses a zero transferFrom amount and unreadable reads', () => {
    assert.throws(() => encodeTransferFrom(OWNER, RECIPIENT, 0n), /greater than zero/)
    assert.throws(() => decodeUint256('0x'), /unreadable/)
    assert.equal(decodeUint256('0x2710'), 10_000n)
  })
})

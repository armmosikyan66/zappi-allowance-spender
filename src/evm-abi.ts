import { keccak_256 } from '@noble/hashes/sha3'
import { assertEvmAddress } from './evm-address.js'

export const TRANSFER_FROM_SELECTOR = selector('transferFrom(address,address,uint256)')
export const ALLOWANCE_SELECTOR = selector('allowance(address,address)')
export const BALANCE_OF_SELECTOR = selector('balanceOf(address)')

export function encodeTransferFrom(
  ownerAddress: string,
  recipientAddress: string,
  amountBaseUnits: bigint,
): string {
  if (amountBaseUnits < 1n) {
    throw new Error('Amount must be greater than zero.')
  }
  return (
    TRANSFER_FROM_SELECTOR +
    padAddress(ownerAddress, 'ownerAddress') +
    padAddress(recipientAddress, 'recipientAddress') +
    padUint256(amountBaseUnits)
  )
}

export function encodeAllowance(ownerAddress: string, spenderAddress: string): string {
  return (
    ALLOWANCE_SELECTOR +
    padAddress(ownerAddress, 'ownerAddress') +
    padAddress(spenderAddress, 'spenderEvmAddress')
  )
}

export function encodeBalanceOf(ownerAddress: string): string {
  return BALANCE_OF_SELECTOR + padAddress(ownerAddress, 'ownerAddress')
}

export function decodeUint256(hex: string): bigint {
  const value = hex.trim().toLowerCase()
  if (!/^0x[0-9a-f]*$/.test(value) || value === '0x') {
    throw new Error('The chain returned an unreadable token amount.')
  }
  return BigInt(value)
}

function selector(signature: string): string {
  const hash = keccak_256(new TextEncoder().encode(signature))
  return `0x${Buffer.from(hash.subarray(0, 4)).toString('hex')}`
}

function padAddress(value: string, label: string): string {
  return assertEvmAddress(value, label).slice(2).toLowerCase().padStart(64, '0')
}

function padUint256(value: bigint): string {
  if (value < 0n) throw new Error('Amount must be greater than zero.')
  const hex = value.toString(16)
  if (hex.length > 64) {
    throw new Error('Amount must fit in a uint256.')
  }
  return hex.padStart(64, '0')
}

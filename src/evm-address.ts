import { secp256k1 } from '@noble/curves/secp256k1'
import { keccak_256 } from '@noble/hashes/sha3'
import { HDKey } from '@scure/bip32'
import { mnemonicToSeedSync, validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'

/** BIP-44 EOA path used by Zappi WDK wallets (`bip44_eoa_v1`). */
export const SPENDER_EVM_PATH = "m/44'/60'/0'/0/0"

/**
 * Deterministic EVM spender address from the sealed BIP-39 spender seed.
 * Never returns the private key.
 */
export function deriveSpenderEvmAddress(phrase: string): string {
  const derived = deriveSpenderEvmKey(phrase)
  try {
    return derived.address
  } finally {
    derived.privateKey.fill(0)
  }
}

export function deriveSpenderEvmKey(phrase: string): {
  address: string
  privateKey: Uint8Array
} {
  if (!validateMnemonic(phrase, wordlist)) {
    throw new Error('The sealed spender seed is not a valid mnemonic.')
  }
  const seed = mnemonicToSeedSync(phrase)
  try {
    const node = HDKey.fromMasterSeed(seed).derive(SPENDER_EVM_PATH)
    if (!node.privateKey) {
      throw new Error('Could not derive the spender EVM key.')
    }
    const privateKey = Uint8Array.from(node.privateKey)
    const uncompressed = secp256k1.getPublicKey(privateKey, false)
    const hash = keccak_256(uncompressed.subarray(1))
    return {
      address: checksumAddress(hash.subarray(12)),
      privateKey,
    }
  } finally {
    seed.fill(0)
  }
}

export function checksumAddress(bytes: Uint8Array): string {
  if (bytes.length !== 20) {
    throw new Error('An EVM address must be 20 bytes.')
  }
  const hex = Buffer.from(bytes).toString('hex')
  const hash = keccak_256(new TextEncoder().encode(hex))
  let checksummed = '0x'
  for (let i = 0; i < hex.length; i += 1) {
    const nibble = hash[i >> 1]! >> (i % 2 === 0 ? 4 : 0) & 0xf
    checksummed += nibble >= 8 ? hex[i]!.toUpperCase() : hex[i]
  }
  return checksummed
}

export function isEvmAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(value.trim())
}

export function assertEvmAddress(value: string, label: string): string {
  const trimmed = value.trim()
  if (!isEvmAddress(trimmed)) {
    throw new Error(`The ${label} must be a 20-byte hex address.`)
  }
  return trimmed
}

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertEvmAddress, deriveSpenderEvmAddress } from './evm-address.js'
import { encodeTransferFrom } from './evm-abi.js'
import { assertAllowedEvmToken, normalizeAddress } from './evm-chains.js'
import { createEvmTokenReader, type EvmTokenReader } from './evm-rpc.js'
import {
  resolveSponsoredGaslessConfig,
  submitSponsoredTransferFrom,
  type EvmPaymasterConfig,
  type SponsoredTransferFromResult,
} from './evm-submit.js'

export interface EvmAllowancePullInput {
  chainId: number
  tokenAddress: string
  ownerAddress: string
  recipientAddress: string
  allowedRecipientAddresses: string[]
  amountBaseUnits: bigint
  idempotencyKey: string
  paymaster?: EvmPaymasterConfig
}

export interface EvmAllowancePullResult {
  txHash: string
  userOpHash: string
  chainId: number
  status: 'confirmed'
  idempotencyKey: string
  spenderEvmAddress: string
}

export interface EvmAllowancePullDeps {
  readSpenderEvmAddress?: (phrase: string) => string
  reader?: EvmTokenReader
  submit?: (input: {
    phrase: string
    pull: EvmAllowancePullInput
    spenderEvmAddress: string
  }) => Promise<SponsoredTransferFromResult>
  storeDir?: string
}

interface StoredPull {
  txHash: string
  userOpHash: string
  chainId: number
  status: 'confirmed'
  idempotencyKey: string
  spenderEvmAddress: string
  tokenAddress: string
  ownerAddress: string
  recipientAddress: string
  amountBaseUnits: string
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/

export function validateEvmAllowancePull(
  input: EvmAllowancePullInput,
): EvmAllowancePullInput {
  const chain = assertAllowedEvmToken(input.chainId, input.tokenAddress)
  const ownerAddress = assertEvmAddress(input.ownerAddress, 'ownerAddress')
  const recipientAddress = assertEvmAddress(
    input.recipientAddress,
    'recipientAddress',
  )
  const allowedRecipientAddresses = readAllowedRecipients(
    input.allowedRecipientAddresses,
  )
  if (
    !allowedRecipientAddresses.some(
      (allowed) =>
        normalizeAddress(allowed) === normalizeAddress(recipientAddress),
    )
  ) {
    throw new Error(
      'This recipient is not on the allowed payout set for this pull.',
    )
  }
  if (input.amountBaseUnits < 1n) {
    throw new Error('Amount must be greater than zero.')
  }
  const idempotencyKey = input.idempotencyKey.trim()
  if (!IDEMPOTENCY_KEY.test(idempotencyKey)) {
    throw new Error(
      'idempotencyKey must be 1-128 characters of letters, digits, dot, underscore, colon, or hyphen.',
    )
  }
  encodeTransferFrom(ownerAddress, recipientAddress, input.amountBaseUnits)
  return {
    chainId: chain.chainId,
    tokenAddress: chain.tokenAddress,
    ownerAddress,
    recipientAddress,
    allowedRecipientAddresses,
    amountBaseUnits: input.amountBaseUnits,
    idempotencyKey,
    paymaster: input.paymaster,
  }
}

/**
 * ERC-20 approve cannot pin the recipient. The chain will still
 * transferFrom to any address until revoke. This check only refuses a
 * recipient Nest did not name for this pull. A stolen spender seed can
 * still move the on-chain allowance until the owner revokes it.
 */
function readAllowedRecipients(value: string[] | undefined): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(
      'allowedRecipientAddresses must name at least one 0x recipient.',
    )
  }
  return value.map((entry, index) =>
    assertEvmAddress(entry, `allowedRecipientAddresses[${index}]`),
  )
}

/**
 * Spender-side EVM pull. Checks a non-zero allowance, then submits
 * transferFrom through the sponsored paymaster. The sealed seed is not logged.
 */
export async function pullEvmAllowance(
  phrase: string,
  raw: EvmAllowancePullInput,
  deps: EvmAllowancePullDeps = {},
): Promise<EvmAllowancePullResult> {
  const input = validateEvmAllowancePull(raw)
  const spenderEvmAddress = (
    deps.readSpenderEvmAddress ?? deriveSpenderEvmAddress
  )(phrase)
  if (deps.storeDir) {
    const stored = await readStoredPull(deps.storeDir, input.idempotencyKey)
    if (stored) {
      assertStoredPullMatches(stored, input, spenderEvmAddress)
      return publicResult(stored)
    }
  }

  const config = resolveSponsoredGaslessConfig(input.chainId, input.paymaster)
  const reader = deps.reader ?? createEvmTokenReader(config.provider)
  const allowance = await reader.allowance(
    input.tokenAddress,
    input.ownerAddress,
    spenderEvmAddress,
  )
  if (allowance === 0n) {
    throw new Error('The on-chain allowance is zero.')
  }
  if (allowance < input.amountBaseUnits) {
    throw new Error('The on-chain allowance is smaller than the pull amount.')
  }
  const balance = await reader.balanceOf(input.tokenAddress, input.ownerAddress)
  if (balance < input.amountBaseUnits) {
    throw new Error('The owner token balance is smaller than the pull amount.')
  }

  const submitted = deps.submit
    ? await deps.submit({ phrase, pull: input, spenderEvmAddress })
    : await submitSponsoredTransferFrom({
        phrase,
        chainId: input.chainId,
        tokenAddress: input.tokenAddress,
        ownerAddress: input.ownerAddress,
        recipientAddress: input.recipientAddress,
        amountBaseUnits: input.amountBaseUnits,
        spenderEvmAddress,
        paymaster: input.paymaster,
      })

  const result: EvmAllowancePullResult = {
    txHash: submitted.txHash,
    userOpHash: submitted.userOpHash,
    chainId: input.chainId,
    status: submitted.status,
    idempotencyKey: input.idempotencyKey,
    spenderEvmAddress,
  }
  if (deps.storeDir) {
    await writeStoredPull(deps.storeDir, {
      ...result,
      tokenAddress: input.tokenAddress,
      ownerAddress: input.ownerAddress,
      recipientAddress: input.recipientAddress,
      amountBaseUnits: input.amountBaseUnits.toString(),
    })
  }
  return result
}

function publicResult(stored: StoredPull): EvmAllowancePullResult {
  return {
    txHash: stored.txHash,
    userOpHash: stored.userOpHash,
    chainId: stored.chainId,
    status: stored.status,
    idempotencyKey: stored.idempotencyKey,
    spenderEvmAddress: stored.spenderEvmAddress,
  }
}

function assertStoredPullMatches(
  stored: StoredPull,
  input: EvmAllowancePullInput,
  spenderEvmAddress: string,
): void {
  if (
    stored.chainId !== input.chainId ||
    normalizeAddress(stored.tokenAddress) !==
      normalizeAddress(input.tokenAddress) ||
    normalizeAddress(stored.ownerAddress) !==
      normalizeAddress(input.ownerAddress) ||
    normalizeAddress(stored.recipientAddress) !==
      normalizeAddress(input.recipientAddress) ||
    stored.amountBaseUnits !== input.amountBaseUnits.toString() ||
    normalizeAddress(stored.spenderEvmAddress) !==
      normalizeAddress(spenderEvmAddress)
  ) {
    throw new Error(
      'This idempotencyKey was already used for a different EVM pull.',
    )
  }
}

function pullsPath(dir: string): string {
  return join(dir, 'evm-pulls.json')
}

async function readStoredPull(
  dir: string,
  idempotencyKey: string,
): Promise<StoredPull | null> {
  try {
    const text = await readFile(pullsPath(dir), 'utf8')
    const parsed = JSON.parse(text) as Record<string, StoredPull>
    return parsed[idempotencyKey] ?? null
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

async function writeStoredPull(dir: string, stored: StoredPull): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  let current: Record<string, StoredPull> = {}
  try {
    current = JSON.parse(await readFile(pullsPath(dir), 'utf8')) as Record<
      string,
      StoredPull
    >
  } catch (error) {
    if (!isMissing(error)) throw error
  }
  current[stored.idempotencyKey] = stored
  await writeFile(pullsPath(dir), `${JSON.stringify(current, null, 2)}\n`, {
    mode: 0o600,
  })
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  )
}

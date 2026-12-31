#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'
import { deriveSpenderEvmAddress } from './evm-address.js'
import { pullAllowance, type AllowancePullInput } from './pull.js'
import {
  pullEvmAllowance,
  type EvmAllowancePullInput,
  type EvmAllowancePullResult,
} from './pull-evm.js'
import { readSealedPhrase, spenderDirectory, writeSealedPhrase } from './seal.js'
import { asPullWallet, withSpenderWallet } from './wallet.js'
import type { EvmPaymasterConfig } from './evm-submit.js'

export function spenderVersion(): string {
  // scripts/build-bin.mjs replaces these two env reads in the standalone
  // binary. The binary has no package.json beside it.
  if (process.env.ZAPPI_ALLOWANCE_SPENDER_STANDALONE === '1') {
    const embedded = process.env.ZAPPI_ALLOWANCE_SPENDER_EMBEDDED_VERSION?.trim() ?? ''
    if (!embedded) throw new Error('The standalone spender has no version.')
    return embedded
  }
  const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }
  if (!pkg.version) throw new Error('The spender package has no version.')
  return pkg.version
}

export async function ensureSpenderPhrase(dir: string): Promise<string> {
  const existing = await readSealedPhrase(dir)
  if (existing) return existing
  const phrase = generateMnemonic(wordlist, 128)
  await writeSealedPhrase(dir, phrase)
  return phrase
}

export interface SpenderPublicInfo {
  spenderPublicKey: string
  spenderEvmAddress: string
}

export async function printSpenderPublicKey(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const info = await readSpenderPublicInfo(env)
  return info.spenderPublicKey
}

export async function readSpenderPublicInfo(
  env: NodeJS.ProcessEnv = process.env,
): Promise<SpenderPublicInfo> {
  const phrase = await ensureSpenderPhrase(spenderDirectory(env))
  const bytes = Buffer.from(phrase, 'utf8')
  try {
    const spenderPublicKey = await withSpenderWallet(phrase, (wallet) =>
      wallet.getIdentityPublicKey(),
    )
    return {
      spenderPublicKey,
      spenderEvmAddress: deriveSpenderEvmAddress(phrase),
    }
  } finally {
    bytes.fill(0)
  }
}

export async function pullSpenderAllowance(
  input: AllowancePullInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const phrase = await readSealedPhrase(spenderDirectory(env))
  if (!phrase) {
    throw new Error('Run pubkey once so this machine has a spender key.')
  }
  const bytes = Buffer.from(phrase, 'utf8')
  try {
    const tx = await withSpenderWallet(phrase, (wallet) =>
      pullAllowance(asPullWallet(wallet), input),
    )
    return tx.txId
  } finally {
    bytes.fill(0)
  }
}

export async function pullSpenderEvmAllowance(
  input: EvmAllowancePullInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EvmAllowancePullResult> {
  const dir = spenderDirectory(env)
  const phrase = await readSealedPhrase(dir)
  if (!phrase) {
    throw new Error('Run pubkey once so this machine has a spender key.')
  }
  const bytes = Buffer.from(phrase, 'utf8')
  try {
    return await pullEvmAllowance(phrase, input, { storeDir: dir })
  } finally {
    bytes.fill(0)
  }
}

export function parsePullArgs(argv: string[]): AllowancePullInput {
  const read = (flag: string): string => {
    const index = argv.indexOf(flag)
    const value = index >= 0 ? argv[index + 1] : undefined
    if (!value || value.startsWith('--')) {
      throw new Error(`Missing ${flag}.`)
    }
    return value
  }
  let tokenAmount: bigint
  try {
    tokenAmount = BigInt(read('--amount'))
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Missing')) throw error
    throw new Error('Amount must be a whole number of token units.')
  }
  return {
    allowanceId: read('--allowance-id'),
    ownerPublicKey: read('--owner-public-key'),
    tokenIdentifier: read('--token-identifier'),
    receiverPublicKey: read('--receiver-public-key'),
    tokenAmount,
  }
}

const FROM_JSON_FLAG = '--from-json'

const JSON_FIELD_ALIASES: Record<keyof AllowancePullInput, string[]> = {
  allowanceId: ['allowanceId', 'allowance_id'],
  ownerPublicKey: ['ownerPublicKey', 'owner_public_key'],
  tokenIdentifier: ['tokenIdentifier', 'token_identifier'],
  receiverPublicKey: ['receiverPublicKey', 'receiver_public_key'],
  tokenAmount: ['amount', 'tokenAmount', 'token_amount'],
}

export const PULL_HELP = `Usage:
  zappi-allowance-spender pull \\
    --allowance-id <32 hex chars> \\
    --owner-public-key <66 hex chars> \\
    --token-identifier <64 hex chars> \\
    --receiver-public-key <66 hex chars> \\
    --amount <token units>
  zappi-allowance-spender pull --from-json [file|-]

Pulls USDB from a Spark token allowance this machine's spender key holds.
Prints the transaction id. The grant recipient list must be non-empty, and
the receiver must be on that list. An empty list is refused.

Options:
  --from-json [file|-]  Read the allowance from a JSON object instead of flags.
                        Reads the file, or stdin when given - or no value.
                        Cannot be combined with the other flags.
  -h, --help            Show this help.

JSON keys may be camelCase or snake_case: allowanceId, ownerPublicKey,
tokenIdentifier, receiverPublicKey, amount (tokenAmount also works).
The amount is a whole number of token units, as a string or a number.
`

function pickJsonField(
  object: Record<string, unknown>,
  field: keyof AllowancePullInput,
): unknown {
  const present = JSON_FIELD_ALIASES[field].filter((key) => key in object)
  if (present.length > 1) {
    throw new Error(`Give ${present.join(' or ')} once, not both.`)
  }
  if (present.length === 0) {
    throw new Error(`Missing ${JSON_FIELD_ALIASES[field][0]} in the JSON.`)
  }
  return object[present[0]!]
}

function jsonString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${label} must be a string in the JSON.`)
  }
  return value.trim()
}

function jsonStringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${label} must be a non-empty array of strings in the JSON.`)
  }
  return value.map((entry, index) => jsonString(entry, `${label}[${index}]`))
}

function jsonAmount(value: unknown): bigint {
  const invalid = new Error('Amount must be a whole number of token units.')
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw invalid
    return BigInt(value)
  }
  if (typeof value === 'string' && /^\s*\d+\s*$/.test(value)) {
    return BigInt(value.trim())
  }
  throw invalid
}

export function parsePullJson(text: string): AllowancePullInput {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('The allowance JSON is not valid.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('The allowance JSON must be an object.')
  }
  const object = parsed as Record<string, unknown>
  return {
    allowanceId: jsonString(pickJsonField(object, 'allowanceId'), 'allowanceId'),
    ownerPublicKey: jsonString(
      pickJsonField(object, 'ownerPublicKey'),
      'ownerPublicKey',
    ),
    tokenIdentifier: jsonString(
      pickJsonField(object, 'tokenIdentifier'),
      'tokenIdentifier',
    ),
    receiverPublicKey: jsonString(
      pickJsonField(object, 'receiverPublicKey'),
      'receiverPublicKey',
    ),
    tokenAmount: jsonAmount(pickJsonField(object, 'tokenAmount')),
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

export async function readPullInput(
  argv: string[],
  readStdinText: () => Promise<string> = readStdin,
): Promise<AllowancePullInput> {
  const index = argv.indexOf(FROM_JSON_FLAG)
  if (index < 0) return parsePullArgs(argv)
  const next = argv[index + 1]
  const hasSource = next !== undefined && !next.startsWith('--')
  const rest = argv.filter((_, i) => i !== index && !(hasSource && i === index + 1))
  if (rest.length > 0) {
    throw new Error('Use --from-json alone, without the other pull flags.')
  }
  const source = hasSource ? next : '-'
  let text: string
  try {
    text = source === '-' ? await readStdinText() : await readFile(source, 'utf8')
  } catch {
    throw new Error(
      source === '-'
        ? 'Could not read the allowance JSON from stdin.'
        : `Could not read the allowance JSON file ${source}.`,
    )
  }
  return parsePullJson(text)
}

export function parsePullEvmArgs(argv: string[]): EvmAllowancePullInput {
  const read = (flags: string[]): string => {
    for (const flag of flags) {
      const index = argv.indexOf(flag)
      const value = index >= 0 ? argv[index + 1] : undefined
      if (value && !value.startsWith('--')) return value
    }
    throw new Error(`Missing ${flags[0]}.`)
  }
  const optional = (flags: string[]): string | undefined => {
    for (const flag of flags) {
      const index = argv.indexOf(flag)
      const value = index >= 0 ? argv[index + 1] : undefined
      if (value && !value.startsWith('--')) return value
    }
    return undefined
  }
  let chainId: number
  try {
    chainId = Number(read(['--chain-id']))
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Missing')) throw error
    throw new Error('chainId must be 8453 (Base) or 9745 (Plasma).')
  }
  if (!Number.isInteger(chainId)) {
    throw new Error('chainId must be 8453 (Base) or 9745 (Plasma).')
  }
  let amountBaseUnits: bigint
  try {
    amountBaseUnits = BigInt(read(['--amount', '--amount-base-units']))
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Missing')) throw error
    throw new Error('Amount must be a whole number of token units.')
  }
  const paymaster = paymasterFromFlags(optional)
  const allowedRecipientAddresses = readRepeated(argv, [
    '--allowed-recipient',
    '--allowed-recipient-address',
  ])
  if (allowedRecipientAddresses.length === 0) {
    throw new Error('Missing --allowed-recipient.')
  }
  return {
    chainId,
    tokenAddress: read(['--token', '--token-address']),
    ownerAddress: read(['--owner', '--owner-address']),
    recipientAddress: read(['--recipient', '--recipient-address']),
    allowedRecipientAddresses,
    amountBaseUnits,
    idempotencyKey: read(['--idempotency-key']),
    paymaster,
  }
}

function readRepeated(argv: string[], flags: string[]): string[] {
  const values: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    if (!flags.includes(argv[i]!)) continue
    const value = argv[i + 1]
    if (!value || value.startsWith('--')) {
      throw new Error(`Missing ${flags[0]}.`)
    }
    values.push(value)
  }
  return values
}

const PULL_EVM_JSON_ALIASES: Record<
  keyof Omit<EvmAllowancePullInput, 'paymaster'>,
  string[]
> = {
  chainId: ['chainId', 'chain_id'],
  tokenAddress: ['tokenAddress', 'token_address', 'token'],
  ownerAddress: [
    'ownerAddress',
    'owner_address',
    'ownerEvmAddress',
    'owner_evm_address',
    'owner',
  ],
  recipientAddress: [
    'recipientAddress',
    'recipient_address',
    'recipientEvmAddress',
    'recipient_evm_address',
    'recipient',
  ],
  allowedRecipientAddresses: [
    'allowedRecipientAddresses',
    'allowed_recipient_addresses',
    'allowedRecipients',
    'allowed_recipients',
  ],
  amountBaseUnits: [
    'amountBaseUnits',
    'amount_base_units',
    'amount',
    'tokenAmount',
    'token_amount',
  ],
  idempotencyKey: ['idempotencyKey', 'idempotency_key'],
}

export const PULL_EVM_HELP = `Usage:
  zappi-allowance-spender pull-evm \\
    --chain-id <8453|9745> \\
    --token <usdc-or-usdt0> \\
    --owner <0x address> \\
    --recipient <0x address> \\
    --allowed-recipient <0x address> \\
    --amount <base units> \\
    --idempotency-key <key>
  zappi-allowance-spender pull-evm --from-json [file|-]

Pulls Base USDC or Plasma USDT0 with ERC-20 transferFrom from an allowance
this machine's spender EVM address holds. Prints JSON with txHash and status.
The recipient must be on --allowed-recipient. The chain cannot pin that
recipient: a stolen spender seed can still transferFrom until revoke.

Options:
  --from-json [file|-]  Read the pull from a JSON object instead of flags.
                        Reads the file, or stdin when given - or no value.
                        Cannot be combined with the other flags.
  --rpc-url             Optional chain RPC override.
  --bundler-url         Optional ERC-4337 bundler override.
  --paymaster-url       Optional paymaster override.
  --sponsorship-policy-id  Optional Candide sponsorship policy id.
  -h, --help            Show this help.

JSON keys may be camelCase or snake_case: chainId, tokenAddress, ownerAddress,
recipientAddress, allowedRecipientAddresses, amountBaseUnits, idempotencyKey.
ownerEvmAddress and recipientEvmAddress also work. Optional paymaster fields:
rpcUrl, bundlerUrl, paymasterUrl, sponsorshipPolicyId.
`

export function parsePullEvmJson(text: string): EvmAllowancePullInput {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('The EVM pull JSON is not valid.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('The EVM pull JSON must be an object.')
  }
  const object = parsed as Record<string, unknown>
  const chainRaw = pickAlias(object, PULL_EVM_JSON_ALIASES.chainId, 'chainId')
  const chainId =
    typeof chainRaw === 'number'
      ? chainRaw
      : typeof chainRaw === 'string' && /^\d+$/.test(chainRaw.trim())
        ? Number(chainRaw.trim())
        : NaN
  if (!Number.isInteger(chainId)) {
    throw new Error('chainId must be 8453 (Base) or 9745 (Plasma).')
  }
  return {
    chainId,
    tokenAddress: jsonString(
      pickAlias(object, PULL_EVM_JSON_ALIASES.tokenAddress, 'tokenAddress'),
      'tokenAddress',
    ),
    ownerAddress: jsonString(
      pickAlias(object, PULL_EVM_JSON_ALIASES.ownerAddress, 'ownerAddress'),
      'ownerAddress',
    ),
    recipientAddress: jsonString(
      pickAlias(
        object,
        PULL_EVM_JSON_ALIASES.recipientAddress,
        'recipientAddress',
      ),
      'recipientAddress',
    ),
    allowedRecipientAddresses: jsonStringList(
      pickAlias(
        object,
        PULL_EVM_JSON_ALIASES.allowedRecipientAddresses,
        'allowedRecipientAddresses',
      ),
      'allowedRecipientAddresses',
    ),
    amountBaseUnits: jsonAmount(
      pickAlias(
        object,
        PULL_EVM_JSON_ALIASES.amountBaseUnits,
        'amountBaseUnits',
      ),
    ),
    idempotencyKey: jsonString(
      pickAlias(
        object,
        PULL_EVM_JSON_ALIASES.idempotencyKey,
        'idempotencyKey',
      ),
      'idempotencyKey',
    ),
    paymaster: paymasterFromJson(object),
  }
}

export async function readPullEvmInput(
  argv: string[],
  readStdinText: () => Promise<string> = readStdin,
): Promise<EvmAllowancePullInput> {
  const index = argv.indexOf(FROM_JSON_FLAG)
  if (index < 0) return parsePullEvmArgs(argv)
  const next = argv[index + 1]
  const hasSource = next !== undefined && !next.startsWith('--')
  const rest = argv.filter((_, i) => i !== index && !(hasSource && i === index + 1))
  if (rest.length > 0) {
    throw new Error('Use --from-json alone, without the other pull-evm flags.')
  }
  const source = hasSource ? next : '-'
  let text: string
  try {
    text = source === '-' ? await readStdinText() : await readFile(source, 'utf8')
  } catch {
    throw new Error(
      source === '-'
        ? 'Could not read the EVM pull JSON from stdin.'
        : `Could not read the EVM pull JSON file ${source}.`,
    )
  }
  return parsePullEvmJson(text)
}

function pickAlias(
  object: Record<string, unknown>,
  aliases: string[],
  label: string,
): unknown {
  const present = aliases.filter((key) => key in object)
  if (present.length > 1) {
    throw new Error(`Give ${present.join(' or ')} once, not both.`)
  }
  if (present.length === 0) {
    throw new Error(`Missing ${label} in the JSON.`)
  }
  return object[present[0]!]
}

function paymasterFromFlags(
  optional: (flags: string[]) => string | undefined,
): EvmPaymasterConfig | undefined {
  const paymaster: EvmPaymasterConfig = {}
  const rpcUrl = optional(['--rpc-url'])
  const bundlerUrl = optional(['--bundler-url'])
  const paymasterUrl = optional(['--paymaster-url'])
  const sponsorshipPolicyId = optional(['--sponsorship-policy-id'])
  if (rpcUrl) paymaster.rpcUrl = rpcUrl
  if (bundlerUrl) paymaster.bundlerUrl = bundlerUrl
  if (paymasterUrl) paymaster.paymasterUrl = paymasterUrl
  if (sponsorshipPolicyId) paymaster.sponsorshipPolicyId = sponsorshipPolicyId
  return Object.keys(paymaster).length > 0 ? paymaster : undefined
}

function paymasterFromJson(
  object: Record<string, unknown>,
): EvmPaymasterConfig | undefined {
  const nested =
    object.paymaster &&
    typeof object.paymaster === 'object' &&
    !Array.isArray(object.paymaster)
      ? (object.paymaster as Record<string, unknown>)
      : object
  const paymaster: EvmPaymasterConfig = {}
  const rpcUrl = optionalJsonString(nested, ['rpcUrl', 'rpc_url'])
  const bundlerUrl = optionalJsonString(nested, ['bundlerUrl', 'bundler_url'])
  const paymasterUrl = optionalJsonString(nested, [
    'paymasterUrl',
    'paymaster_url',
  ])
  const sponsorshipPolicyId = optionalJsonString(nested, [
    'sponsorshipPolicyId',
    'sponsorship_policy_id',
  ])
  if (rpcUrl) paymaster.rpcUrl = rpcUrl
  if (bundlerUrl) paymaster.bundlerUrl = bundlerUrl
  if (paymasterUrl) paymaster.paymasterUrl = paymasterUrl
  if (sponsorshipPolicyId) paymaster.sponsorshipPolicyId = sponsorshipPolicyId
  return Object.keys(paymaster).length > 0 ? paymaster : undefined
}

function optionalJsonString(
  object: Record<string, unknown>,
  aliases: string[],
): string | undefined {
  const present = aliases.filter((key) => key in object)
  if (present.length > 1) {
    throw new Error(`Give ${present.join(' or ')} once, not both.`)
  }
  if (present.length === 0) return undefined
  return jsonString(object[present[0]!], present[0]!)
}

async function main(argv: string[]): Promise<void> {
  const command = argv[0]
  if (command === 'version') {
    process.stdout.write(`${spenderVersion()}\n`)
    return
  }
  if (command === 'pubkey') {
    const args = argv.slice(1)
    if (args.includes('--json')) {
      if (args.some((arg) => arg !== '--json')) {
        throw new Error('pubkey --json does not take other flags.')
      }
      const info = await readSpenderPublicInfo()
      process.stdout.write(`${JSON.stringify(info)}\n`)
      return
    }
    const key = await printSpenderPublicKey()
    process.stdout.write(`${key}\n`)
    return
  }
  if (command === 'status' || command === 'init') {
    const info = await readSpenderPublicInfo()
    process.stdout.write(`${JSON.stringify(info)}\n`)
    return
  }
  if (command === 'pull') {
    const args = argv.slice(1)
    if (args.includes('--help') || args.includes('-h')) {
      process.stdout.write(PULL_HELP)
      return
    }
    const txId = await pullSpenderAllowance(await readPullInput(args))
    process.stdout.write(`${txId}\n`)
    return
  }
  if (command === 'pull-evm') {
    const args = argv.slice(1)
    if (args.includes('--help') || args.includes('-h')) {
      process.stdout.write(PULL_EVM_HELP)
      return
    }
    const result = await pullSpenderEvmAllowance(await readPullEvmInput(args))
    process.stdout.write(`${JSON.stringify(result)}\n`)
    return
  }
  throw new Error(
    'Use version, pubkey, status, pull, or pull-evm with the allowance fields.',
  )
}

// A Node SEA binary's argv[1] is the executable path, not cli.js.
const isDirect =
  process.env.ZAPPI_ALLOWANCE_SPENDER_STANDALONE === '1' ||
  process.argv[1]?.endsWith('cli.js') === true ||
  process.argv[1]?.endsWith('cli.ts') === true
if (isDirect) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Pull failed.'
    process.stderr.write(`${message}\n`)
    process.exitCode = 1
  })
}

export { main }

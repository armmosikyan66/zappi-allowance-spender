#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'
import { pullAllowance, type AllowancePullInput } from './pull.js'
import { readSealedPhrase, spenderDirectory, writeSealedPhrase } from './seal.js'
import { asPullWallet, withSpenderWallet } from './wallet.js'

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

export async function printSpenderPublicKey(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const phrase = await ensureSpenderPhrase(spenderDirectory(env))
  const bytes = Buffer.from(phrase, 'utf8')
  try {
    return await withSpenderWallet(phrase, (wallet) =>
      wallet.getIdentityPublicKey(),
    )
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
Prints the transaction id.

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

async function main(argv: string[]): Promise<void> {
  const command = argv[0]
  if (command === 'version') {
    process.stdout.write(`${spenderVersion()}\n`)
    return
  }
  if (command === 'pubkey') {
    const key = await printSpenderPublicKey()
    process.stdout.write(`${key}\n`)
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
  throw new Error('Use version, pubkey, or pull with the allowance id and amount.')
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

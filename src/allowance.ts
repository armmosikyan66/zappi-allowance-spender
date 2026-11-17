import {
  decodeBech32mTokenIdentifier,
  decodeSparkAddress,
  verifyAllowanceRecord,
  type NetworkType,
} from '@buildonspark/spark-sdk'

/**
 * Official Spark mainnet USDB. The same id the pot page signs.
 * 10,000 token units are one cent.
 */
export const MAINNET_USDB_TOKEN_IDENTIFIER =
  'btkn1xgrvjwey5ngcagvap2dzzvsy4uk8ua9x69k82dwvt5e7ef9drm9qztux87' as const

export const USDB_UNITS_PER_CENT = 10_000n

export const ALLOWANCE_STATUS_ACTIVE = 1
export const ALLOWANCE_STATUS_REVOKED = 2
export const ALLOWANCE_STATUS_EXHAUSTED = 3
export const ALLOWANCE_STATUS_EXPIRED = 4

const PERIOD_SLACK_SECONDS = 60 * 60
const PERIODS = [
  { id: '24h', seconds: 24 * 60 * 60 },
  { id: '7d', seconds: 7 * 24 * 60 * 60 },
  { id: '30d', seconds: 30 * 24 * 60 * 60 },
] as const

export type AllowancePeriod = (typeof PERIODS)[number]['id']

export type AllowanceRecord = Parameters<typeof verifyAllowanceRecord>[0]

export interface AllowanceAmounts {
  capUsdCents: number
  spentUsdCents: number
  remainingUsdCents: number
  periodStartsAt: string
  resetsAt: string
  period?: AllowancePeriod
}

export type AllowanceRead =
  | ({ active: true } & AllowanceAmounts)
  | ({ active: false } & AllowanceAmounts)
  | { active: false; revokedAt: string }
  | { active: false }

export interface AllowanceSnapshot {
  status: number | string
  totalLimit: bigint
  spentAmount: bigint
  totalUnlimited: boolean
  periodStartsAtMs: number
  expiry: Date | null
  revokedAtMs: number | null
}

export interface AllowanceChoice {
  allowanceId: string
  ownerPublicKey: string
  spenderPublicKey: string
  tokenIdentifier: string
  ownerProvidedTimestamp: number
  status: number | string
}

export interface AllowanceQueryFilter {
  ownerPublicKey: string
  spenderPublicKey: string
  tokenIdentifier: string
  includeInactive: true
}

export interface AllowanceReader {
  getIdentityPublicKey(): Promise<string>
  queryTokenAllowances(
    filter: AllowanceQueryFilter,
  ): Promise<readonly AllowanceRecord[]>
}

type SpenderNetwork = Extract<NetworkType, 'MAINNET' | 'REGTEST'>

export function usdbTokenIdentifierHex(network: SpenderNetwork): string {
  let decoded: { tokenIdentifier: Uint8Array }
  try {
    decoded = decodeBech32mTokenIdentifier(
      MAINNET_USDB_TOKEN_IDENTIFIER,
      network,
    )
  } catch {
    throw new Error('Could not load the dollar token.')
  }
  if (decoded.tokenIdentifier.length !== 32) {
    throw new Error('Could not load the dollar token.')
  }
  return Buffer.from(decoded.tokenIdentifier).toString('hex')
}

/** Spark address to the 33-byte owner key `pull` takes as `--owner-public-key`. */
export function ownerPublicKeyFromSparkAddress(
  address: string,
  network: SpenderNetwork,
): string {
  let decoded: { identityPublicKey: string }
  try {
    decoded = decodeSparkAddress(address.trim(), network)
  } catch {
    throw new Error('The spark address is not valid.')
  }
  const key = normalizeHex(decoded.identityPublicKey)
  if (!isCompressedKey(key)) throw new Error('The spark address is not valid.')
  return key
}

/**
 * Latest matching grant. A revoked row wins when its timestamp is the latest,
 * including a tie, so a cleared id still reports that revoke.
 */
export function selectAllowanceChoice<T extends AllowanceChoice>(
  rows: readonly T[],
  filter: {
    ownerPublicKey: string
    spenderPublicKey: string
    tokenIdentifier: string
    allowanceId?: string
  },
): T | null {
  const owner = normalizeHex(filter.ownerPublicKey)
  const spender = normalizeHex(filter.spenderPublicKey)
  const token = normalizeHex(filter.tokenIdentifier)
  const allowanceId = filter.allowanceId
    ? normalizeHex(filter.allowanceId)
    : undefined
  let chosen: T | null = null
  for (const row of rows) {
    if (normalizeHex(row.ownerPublicKey) !== owner) continue
    if (normalizeHex(row.spenderPublicKey) !== spender) continue
    if (normalizeHex(row.tokenIdentifier) !== token) continue
    if (allowanceId && normalizeHex(row.allowanceId) !== allowanceId) continue
    if (!chosen || isLaterGrant(row, chosen)) chosen = row
  }
  return chosen
}

export function mapAllowanceSnapshot(
  row: AllowanceSnapshot,
  now: Date,
): AllowanceRead {
  if (isRevokedStatus(row.status)) {
    if (row.revokedAtMs === null || !Number.isFinite(row.revokedAtMs)) {
      throw new Error('The allowance has no revoke time.')
    }
    return {
      active: false,
      revokedAt: new Date(row.revokedAtMs).toISOString(),
    }
  }
  if (row.totalUnlimited) throw new Error('The allowance has no dollar cap.')
  if (!Number.isFinite(row.periodStartsAtMs)) {
    throw new Error('The allowance has no start.')
  }
  const expiryMs = row.expiry?.getTime()
  if (expiryMs === undefined || !Number.isFinite(expiryMs)) {
    throw new Error('The allowance has no expiry.')
  }
  const capUsdCents = unitsToCents(row.totalLimit, 'limit')
  const spentUsdCents = unitsToCents(row.spentAmount, 'spent')
  const remainingUsdCents = Math.max(0, capUsdCents - spentUsdCents)
  const period = periodId(row.periodStartsAtMs, expiryMs)
  const amounts: AllowanceAmounts = {
    capUsdCents,
    spentUsdCents,
    remainingUsdCents,
    periodStartsAt: new Date(row.periodStartsAtMs).toISOString(),
    resetsAt: new Date(expiryMs).toISOString(),
    ...(period ? { period } : {}),
  }
  const active =
    isActiveStatus(row.status) &&
    remainingUsdCents > 0 &&
    now.getTime() < expiryMs
  if (active) return { active: true, ...amounts }
  return { active: false, ...amounts }
}

export function allowanceText(read: AllowanceRead): string {
  const line = read.active
    ? `You can spend ${formatUsd(read.remainingUsdCents)} of ${formatUsd(read.capUsdCents)} USD until ${read.resetsAt}.`
    : 'This allowance is off.'
  return `${line}\n${JSON.stringify(read)}\n`
}

/**
 * Verify before reading the cap or the expiry. A failed check throws, so the
 * caller writes nothing that contains an amount.
 */
export function renderVerifiedRecord(
  record: AllowanceRecord | null,
  now: Date,
  verify: (record: AllowanceRecord) => void = verifyAllowanceRecord,
): string {
  if (!record) return allowanceText({ active: false })
  verify(record)
  return allowanceText(mapAllowanceSnapshot(snapshotFromRecord(record), now))
}

/**
 * One query as this spender. Does not create, revoke, pull, or pay.
 * `includeInactive` is always set so a revoked, exhausted, or expired grant
 * is still the row we map.
 */
export async function readTokenAllowance(
  wallet: AllowanceReader,
  input: {
    ownerPublicKey: string
    tokenIdentifier: string
    allowanceId?: string
    now?: Date
  },
  verify: (record: AllowanceRecord) => void = verifyAllowanceRecord,
): Promise<string> {
  const spenderPublicKey = normalizeHex(await wallet.getIdentityPublicKey())
  if (!isCompressedKey(spenderPublicKey)) {
    throw new Error('The spender key is not a compressed public key.')
  }
  const ownerPublicKey = normalizeHex(input.ownerPublicKey)
  const tokenIdentifier = normalizeHex(input.tokenIdentifier)
  const rows = await wallet.queryTokenAllowances({
    ownerPublicKey,
    spenderPublicKey,
    tokenIdentifier,
    includeInactive: true,
  })
  if (!Array.isArray(rows)) {
    throw new Error('The allowance query returned no list.')
  }
  for (const record of rows) verify(record)
  const chosen = selectRecord(rows, {
    ownerPublicKey,
    spenderPublicKey,
    tokenIdentifier,
    allowanceId: input.allowanceId,
  })
  if (!chosen) return allowanceText({ active: false })
  return allowanceText(
    mapAllowanceSnapshot(snapshotFromRecord(chosen), input.now ?? new Date()),
  )
}

function selectRecord(
  records: readonly AllowanceRecord[],
  filter: {
    ownerPublicKey: string
    spenderPublicKey: string
    tokenIdentifier: string
    allowanceId?: string
  },
): AllowanceRecord | null {
  const paired: Array<{ record: AllowanceRecord; choice: AllowanceChoice }> = []
  for (const record of records) {
    const choice = choiceFromRecord(record)
    if (!choice) throw new Error('The allowance record has no payload.')
    paired.push({ record, choice })
  }
  const chosen = selectAllowanceChoice(
    paired.map((entry) => entry.choice),
    filter,
  )
  if (!chosen) return null
  return paired.find((entry) => entry.choice === chosen)?.record ?? null
}

function choiceFromRecord(record: AllowanceRecord): AllowanceChoice | null {
  const payload = record.allowancePayload
  if (!payload) return null
  const allowanceId = bytesToHex(payload.allowanceId)
  const ownerPublicKey = bytesToHex(payload.ownerPublicKey)
  const spenderPublicKey = bytesToHex(payload.spenderPublicKey)
  const tokenIdentifier = bytesToHex(payload.tokenIdentifier)
  if (!allowanceId || !ownerPublicKey || !spenderPublicKey || !tokenIdentifier) {
    return null
  }
  const timestamp = payload.ownerProvidedTimestamp
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return null
  return {
    allowanceId,
    ownerPublicKey,
    spenderPublicKey,
    tokenIdentifier,
    ownerProvidedTimestamp: timestamp,
    status: record.status,
  }
}

function snapshotFromRecord(record: AllowanceRecord): AllowanceSnapshot {
  const payload = record.allowancePayload
  if (!payload) throw new Error('The allowance record has no payload.')
  return {
    status: record.status,
    totalLimit: uint128ToBigInt(payload.totalLimit, 'limit'),
    spentAmount: uint128ToBigInt(record.spentAmount, 'spent'),
    totalUnlimited: payload.totalUnlimited === true,
    periodStartsAtMs: payload.ownerProvidedTimestamp,
    expiry: payload.expiryTime instanceof Date ? payload.expiryTime : null,
    revokedAtMs: isRevokedStatus(record.status)
      ? record.ownerProvidedRevokeTimestamp
      : null,
  }
}

function isLaterGrant(row: AllowanceChoice, chosen: AllowanceChoice): boolean {
  if (row.ownerProvidedTimestamp !== chosen.ownerProvidedTimestamp) {
    return row.ownerProvidedTimestamp > chosen.ownerProvidedTimestamp
  }
  return isRevokedStatus(row.status) && !isRevokedStatus(chosen.status)
}

function periodId(startMs: number, endMs: number): AllowancePeriod | undefined {
  const span = Math.round((endMs - startMs) / 1000)
  return PERIODS.find(
    (choice) => Math.abs(span - choice.seconds) <= PERIOD_SLACK_SECONDS,
  )?.id
}

function unitsToCents(units: bigint, kind: 'limit' | 'spent'): number {
  const message =
    kind === 'limit'
      ? 'The allowance limit is not a whole number of cents.'
      : 'The amount spent is not a whole number of cents.'
  if (units < 0n || units % USDB_UNITS_PER_CENT !== 0n) throw new Error(message)
  const cents = units / USDB_UNITS_PER_CENT
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(message)
  return Number(cents)
}

function uint128ToBigInt(
  bytes: Uint8Array | undefined,
  kind: 'limit' | 'spent',
): bigint {
  const message =
    kind === 'limit'
      ? 'The allowance limit is not a whole number of cents.'
      : 'The amount spent is not a whole number of cents.'
  if (!bytes || bytes.length === 0) return 0n
  if (bytes.length > 16) throw new Error(message)
  let value = 0n
  for (const byte of bytes) value = (value << 8n) + BigInt(byte)
  return value
}

function formatUsd(cents: number): string {
  const whole = Math.trunc(cents / 100)
  const fraction = String(Math.abs(cents % 100)).padStart(2, '0')
  return `${whole}.${fraction}`
}

function isActiveStatus(status: number | string): boolean {
  return (
    status === ALLOWANCE_STATUS_ACTIVE ||
    status === 'TOKEN_ALLOWANCE_STATUS_ACTIVE'
  )
}

function isRevokedStatus(status: number | string): boolean {
  return (
    status === ALLOWANCE_STATUS_REVOKED ||
    status === 'TOKEN_ALLOWANCE_STATUS_REVOKED'
  )
}

function isCompressedKey(key: string): boolean {
  return /^(02|03)[0-9a-f]{64}$/.test(key)
}

function normalizeHex(value: string): string {
  return value.trim().toLowerCase().replace(/^0x/, '')
}

function bytesToHex(bytes: Uint8Array | undefined): string {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return ''
  return Buffer.from(bytes).toString('hex')
}

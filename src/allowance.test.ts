import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { secp256k1 } from '@noble/curves/secp256k1'
import { encodeSparkAddress } from '@buildonspark/spark-sdk'
import { main, parseAllowanceArgs } from './cli.js'
import {
  ALLOWANCE_STATUS_ACTIVE,
  ALLOWANCE_STATUS_EXHAUSTED,
  ALLOWANCE_STATUS_EXPIRED,
  ALLOWANCE_STATUS_REVOKED,
  allowanceText,
  MAINNET_USDB_TOKEN_IDENTIFIER,
  mapAllowanceSnapshot,
  ownerPublicKeyFromSparkAddress,
  readTokenAllowance,
  renderVerifiedRecord,
  selectAllowanceChoice,
  usdbTokenIdentifierHex,
  type AllowanceChoice,
  type AllowanceReader,
  type AllowanceRecord,
  type AllowanceSnapshot,
} from './allowance.js'

const START = Date.parse('2026-11-17T12:00:00.000Z')
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const OWNER = `02${'11'.repeat(32)}`
const SPENDER = `03${'22'.repeat(32)}`
const TOKEN = '33'.repeat(32)
const OLDER_ID = 'aa'.repeat(16)
const NEWER_ID = 'bb'.repeat(16)

function usdUnits(cents: number): bigint {
  return BigInt(cents) * 10_000n
}

function u128(value: bigint): Uint8Array {
  const bytes = new Uint8Array(16)
  let rest = value
  for (let index = 15; index >= 0; index -= 1) {
    bytes[index] = Number(rest & 0xffn)
    rest >>= 8n
  }
  return bytes
}

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, 'hex'))
}

function snapshot(overrides: Partial<AllowanceSnapshot> = {}): AllowanceSnapshot {
  return {
    status: ALLOWANCE_STATUS_ACTIVE,
    totalLimit: usdUnits(10_000),
    spentAmount: 0n,
    totalUnlimited: false,
    periodStartsAtMs: START,
    expiry: new Date(START + DAY),
    revokedAtMs: null,
    ...overrides,
  }
}

function record(input: {
  allowanceId: string
  ownerPublicKey?: string
  spenderPublicKey?: string
  tokenIdentifier?: string
  status: number
  totalLimit: bigint
  spentAmount: bigint
  periodStartsAtMs: number
  expiry: Date
  revokedAtMs?: number
}): AllowanceRecord {
  return {
    allowancePayload: {
      allowanceId: hexToBytes(input.allowanceId),
      ownerPublicKey: hexToBytes(input.ownerPublicKey ?? OWNER),
      spenderPublicKey: hexToBytes(input.spenderPublicKey ?? SPENDER),
      tokenIdentifier: hexToBytes(input.tokenIdentifier ?? TOKEN),
      totalLimit: u128(input.totalLimit),
      expiryTime: input.expiry,
      ownerProvidedTimestamp: input.periodStartsAtMs,
      totalUnlimited: false,
    },
    spentAmount: u128(input.spentAmount),
    status: input.status,
    ownerProvidedRevokeTimestamp: input.revokedAtMs ?? 0,
  } as AllowanceRecord
}

describe('mapAllowanceSnapshot', () => {
  const now = new Date(START + HOUR)

  it('maps an active grant to cents, the period, and the spend sentence', () => {
    const read = mapAllowanceSnapshot(snapshot(), now)
    assert.deepEqual(read, {
      active: true,
      capUsdCents: 10_000,
      spentUsdCents: 0,
      remainingUsdCents: 10_000,
      periodStartsAt: '2026-11-17T12:00:00.000Z',
      resetsAt: '2026-11-18T12:00:00.000Z',
      period: '24h',
    })
    const text = allowanceText(read)
    assert.equal(
      text,
      'You can spend 100.00 of 100.00 USD until 2026-11-18T12:00:00.000Z.\n' +
        `${JSON.stringify(read)}\n`,
    )
    assert.deepEqual(text.split('\n'), [
      'You can spend 100.00 of 100.00 USD until 2026-11-18T12:00:00.000Z.',
      JSON.stringify(read),
      '',
    ])
  })

  it('marks an exhausted grant inactive and keeps the amounts', () => {
    const read = mapAllowanceSnapshot(
      snapshot({
        status: ALLOWANCE_STATUS_EXHAUSTED,
        spentAmount: usdUnits(12_000),
      }),
      now,
    )
    assert.equal(read.active, false)
    assert.deepEqual(read, {
      active: false,
      capUsdCents: 10_000,
      spentUsdCents: 12_000,
      remainingUsdCents: 0,
      periodStartsAt: '2026-11-17T12:00:00.000Z',
      resetsAt: '2026-11-18T12:00:00.000Z',
      period: '24h',
    })
    assert.equal(allowanceText(read).split('\n')[0], 'This allowance is off.')
  })

  it('marks an expired grant inactive and keeps the amounts', () => {
    const read = mapAllowanceSnapshot(
      snapshot({ status: ALLOWANCE_STATUS_EXPIRED, spentAmount: usdUnits(250) }),
      now,
    )
    assert.deepEqual(read, {
      active: false,
      capUsdCents: 10_000,
      spentUsdCents: 250,
      remainingUsdCents: 9_750,
      periodStartsAt: '2026-11-17T12:00:00.000Z',
      resetsAt: '2026-11-18T12:00:00.000Z',
      period: '24h',
    })
  })

  it('marks a grant at expiry inactive and keeps the amounts', () => {
    const expiry = new Date(START + DAY)
    const read = mapAllowanceSnapshot(snapshot({ expiry }), expiry)
    assert.equal(read.active, false)
    if (!('capUsdCents' in read)) throw new Error('expected amounts')
    assert.equal(read.capUsdCents, 10_000)
    assert.equal(read.remainingUsdCents, 10_000)
    assert.equal(read.resetsAt, '2026-11-18T12:00:00.000Z')
  })

  it('maps a revoked grant to active false and revokedAt', () => {
    const revokedAtMs = START + 2 * HOUR
    const read = mapAllowanceSnapshot(
      snapshot({
        status: ALLOWANCE_STATUS_REVOKED,
        totalLimit: 1n,
        spentAmount: 1n,
        revokedAtMs,
      }),
      now,
    )
    assert.deepEqual(read, {
      active: false,
      revokedAt: '2026-11-17T14:00:00.000Z',
    })
    const text = allowanceText(read)
    assert.equal(
      text,
      `This allowance is off.\n${JSON.stringify(read)}\n`,
    )
    assert.equal(text.includes('capUsdCents'), false)
    assert.equal(text.includes('You can spend'), false)
  })

  it('maps no row to active false and nothing else', () => {
    const text = allowanceText({ active: false })
    assert.equal(text, 'This allowance is off.\n{"active":false}\n')
    assert.deepEqual(JSON.parse(text.split('\n')[1] ?? ''), { active: false })
  })

  it('rejects a limit that does not divide into cents', () => {
    assert.throws(
      () => mapAllowanceSnapshot(snapshot({ totalLimit: usdUnits(10_000) + 1n }), now),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal(
          error.message,
          'The allowance limit is not a whole number of cents.',
        )
        assert.equal(/\d/.test(error.message), false)
        return true
      },
    )
    assert.throws(
      () => mapAllowanceSnapshot(snapshot({ spentAmount: 1n }), now),
      /not a whole number of cents/,
    )
  })

  it('names 24h, 7d, or 30d only within one hour', () => {
    const readAt = (seconds: number) =>
      mapAllowanceSnapshot(
        snapshot({ expiry: new Date(START + seconds * 1000) }),
        new Date(START),
      )

    const within = readAt(24 * 60 * 60 + 60 * 60)
    const outside = readAt(24 * 60 * 60 + 60 * 60 + 1)
    const early = readAt(24 * 60 * 60 - 60 * 60)
    const tooEarly = readAt(24 * 60 * 60 - 60 * 60 - 1)
    const week = readAt(7 * 24 * 60 * 60)
    const month = readAt(30 * 24 * 60 * 60)
    const tenDays = readAt(10 * 24 * 60 * 60)

    assert.equal('period' in within && within.period, '24h')
    assert.equal('period' in early && early.period, '24h')
    assert.equal('period' in outside, false)
    assert.equal('period' in tooEarly, false)
    assert.equal('period' in week && week.period, '7d')
    assert.equal('period' in month && month.period, '30d')
    assert.equal('period' in tenDays, false)
    for (const read of [outside, tooEarly, tenDays]) {
      if (!('periodStartsAt' in read)) throw new Error('expected times')
      assert.equal(read.periodStartsAt, '2026-11-17T12:00:00.000Z')
      assert.equal(typeof read.resetsAt, 'string')
      assert.equal(JSON.stringify(read).includes('"period"'), false)
    }
  })
})

describe('selectAllowanceChoice', () => {
  const older: AllowanceChoice = {
    allowanceId: OLDER_ID,
    ownerPublicKey: OWNER,
    spenderPublicKey: SPENDER,
    tokenIdentifier: TOKEN,
    ownerProvidedTimestamp: START,
    status: ALLOWANCE_STATUS_ACTIVE,
  }
  const newerRevoked: AllowanceChoice = {
    ...older,
    allowanceId: NEWER_ID,
    ownerProvidedTimestamp: START + HOUR,
    status: ALLOWANCE_STATUS_REVOKED,
  }

  it('uses the revoked row when that grant is the latest', () => {
    const chosen = selectAllowanceChoice([older, newerRevoked], {
      ownerPublicKey: OWNER,
      spenderPublicKey: SPENDER,
      tokenIdentifier: TOKEN,
    })
    assert.equal(chosen?.allowanceId, NEWER_ID)
  })

  it('keeps the requested id when a newer grant exists', () => {
    const chosen = selectAllowanceChoice([older, newerRevoked], {
      ownerPublicKey: OWNER,
      spenderPublicKey: SPENDER,
      tokenIdentifier: TOKEN,
      allowanceId: OLDER_ID,
    })
    assert.equal(chosen?.allowanceId, OLDER_ID)
  })

  it('returns no row when nothing matches', () => {
    assert.equal(
      selectAllowanceChoice([older], {
        ownerPublicKey: OWNER,
        spenderPublicKey: SPENDER,
        tokenIdentifier: TOKEN,
        allowanceId: 'cc'.repeat(16),
      }),
      null,
    )
  })
})

describe('readTokenAllowance', () => {
  const now = new Date(START + 30 * 60 * 1000)
  const older = record({
    allowanceId: OLDER_ID,
    status: ALLOWANCE_STATUS_ACTIVE,
    totalLimit: usdUnits(10_000),
    spentAmount: 0n,
    periodStartsAtMs: START,
    expiry: new Date(START + DAY),
  })
  const newer = record({
    allowanceId: NEWER_ID,
    status: ALLOWANCE_STATUS_REVOKED,
    totalLimit: usdUnits(5_000),
    spentAmount: 0n,
    periodStartsAtMs: START + HOUR,
    expiry: new Date(START + HOUR + DAY),
    revokedAtMs: START + 2 * HOUR,
  })

  function reader(rows: readonly AllowanceRecord[]): {
    wallet: AllowanceReader
    filters: unknown[]
  } {
    const filters: unknown[] = []
    return {
      filters,
      wallet: {
        getIdentityPublicKey: async () => SPENDER.toUpperCase(),
        queryTokenAllowances: async (filter) => {
          filters.push(filter)
          return rows
        },
      },
    }
  }

  it('queries this spender with inactive rows and reports the latest revoke', async () => {
    const { wallet, filters } = reader([older, newer])
    const verified: AllowanceRecord[] = []
    const text = await readTokenAllowance(
      wallet,
      { ownerPublicKey: OWNER, tokenIdentifier: TOKEN, now },
      (entry) => {
        verified.push(entry)
      },
    )
    assert.deepEqual(filters, [
      {
        ownerPublicKey: OWNER,
        spenderPublicKey: SPENDER,
        tokenIdentifier: TOKEN,
        includeInactive: true,
      },
    ])
    assert.equal(verified.includes(newer), true)
    assert.equal(text.startsWith('This allowance is off.\n'), true)
    assert.deepEqual(JSON.parse(text.trim().split('\n')[1] ?? ''), {
      active: false,
      revokedAt: '2026-11-17T14:00:00.000Z',
    })
    assert.equal(text.includes('You can spend'), false)
    assert.equal(text.includes('5000'), false)
    assert.equal(text.includes('10000'), false)
  })

  it('prints no amounts when verification fails', async () => {
    const { wallet } = reader([older])
    let text = ''
    await assert.rejects(
      async () => {
        text = await readTokenAllowance(
          wallet,
          { ownerPublicKey: OWNER, tokenIdentifier: TOKEN, now },
          () => {
            throw new Error('owner signature does not verify')
          },
        )
      },
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal(error.message, 'owner signature does not verify')
        assert.equal(/\d/.test(error.message), false)
        return true
      },
    )
    assert.equal(text, '')
  })

  it('verifies before mapping an uneven limit', () => {
    const uneven = record({
      allowanceId: OLDER_ID,
      status: ALLOWANCE_STATUS_ACTIVE,
      totalLimit: 1n,
      spentAmount: 0n,
      periodStartsAtMs: START,
      expiry: new Date(START + DAY),
    })
    let text = ''
    assert.throws(
      () => {
        text = renderVerifiedRecord(uneven, now, () => {
          throw new Error('owner signature does not verify')
        })
      },
      /does not verify/,
    )
    assert.equal(text, '')
  })

  it('reports no row when the query is empty', async () => {
    const { wallet } = reader([])
    const text = await readTokenAllowance(
      wallet,
      { ownerPublicKey: OWNER, tokenIdentifier: TOKEN, now },
      () => {
        throw new Error('should not verify')
      },
    )
    assert.equal(text, 'This allowance is off.\n{"active":false}\n')
  })
})

describe('allowance command args', () => {
  it('decodes a spark address to the owner public key', () => {
    const { publicKey } = secp256k1.keygen()
    const hex = Buffer.from(publicKey).toString('hex')
    const address = encodeSparkAddress({
      identityPublicKey: hex,
      network: 'MAINNET',
    })
    assert.equal(ownerPublicKeyFromSparkAddress(address, 'MAINNET'), hex)
  })

  it('decodes the mainnet USDB identifier', () => {
    assert.equal(
      MAINNET_USDB_TOKEN_IDENTIFIER,
      'btkn1xgrvjwey5ngcagvap2dzzvsy4uk8ua9x69k82dwvt5e7ef9drm9qztux87',
    )
    const hex = usdbTokenIdentifierHex('MAINNET')
    assert.match(hex, /^[0-9a-f]{64}$/)
  })

  it('reads the spark address and an optional allowance id', () => {
    assert.deepEqual(parseAllowanceArgs(['--spark-address', 'spark1example']), {
      sparkAddress: 'spark1example',
    })
    assert.deepEqual(
      parseAllowanceArgs([
        '--allowance-id',
        NEWER_ID.toUpperCase(),
        '--spark-address',
        'spark1example',
      ]),
      { sparkAddress: 'spark1example', allowanceId: NEWER_ID },
    )
    assert.throws(() => parseAllowanceArgs([]), /Missing --spark-address/)
    assert.throws(
      () => parseAllowanceArgs(['--spark-address', 'spark1example', '--allowance-id', 'zz']),
      /16 bytes of hex/,
    )
  })

  it('recognizes the allowance command', async () => {
    await assert.rejects(() => main(['allowance']), /Missing --spark-address/)
    await assert.rejects(() => main(['nope']), /pull, or allowance/)
  })
})

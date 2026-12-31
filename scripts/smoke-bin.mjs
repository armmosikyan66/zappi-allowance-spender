#!/usr/bin/env node
/**
 * smoke-bin.mjs — run a built spender binary without touching a real seal.
 *
 *   node scripts/smoke-bin.mjs dist/bin/zappi-allowance-spender-darwin-arm64
 *   node scripts/smoke-bin.mjs <binary> 120000
 *
 * Checks `version`, then `pubkey` (Spark wallet init, no Zappi API).
 * Also checks `pubkey --json` and `status` print `spenderEvmAddress`,
 * that a later `pubkey` keeps the same seal, and that `pull-evm` refuses
 * a missing `--allowed-recipient`, a missing `--idempotency-key`, and a
 * recipient that is not on `--allowed-recipient`.
 * Set ZAPPI_ALLOWANCE_SPENDER_SMOKE_SPARK=0 to skip pubkey.
 * HOME and ZAPPI_ALLOWANCE_SPENDER_DIR point at a scratch directory.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
const bin = process.argv[2]
const timeoutMs = Number(process.argv[3] || 120000)

if (!bin) {
  console.error('usage: node scripts/smoke-bin.mjs <binary> [timeoutMs]')
  process.exit(1)
}

function run(args, home, timeout) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        ZAPPI_ALLOWANCE_SPENDER_DIR: join(home, 'seal'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve({ code: 124, stdout, stderr: `${stderr}\ntimed out\n` })
    }, timeout)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ code: 127, stdout, stderr: `${stderr}${error.message}\n` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}

const home = mkdtempSync(join(tmpdir(), 'zappi-spender-smoke-'))
try {
  const version = await run(['version'], home, 30000)
  if (version.code !== 0 || version.stdout.trim() !== pkg.version) {
    console.error(version.stderr)
    throw new Error(`version failed: ${JSON.stringify(version.stdout.trim())}`)
  }
  const usage = await run([], home, 30000)
  if (usage.code === 0) throw new Error('a missing command should fail')
  if (!/version, pubkey, status, pull, or pull-evm/.test(usage.stderr)) {
    throw new Error(`unexpected usage stderr: ${usage.stderr.trim()}`)
  }
  if (process.env.ZAPPI_ALLOWANCE_SPENDER_SMOKE_SPARK === '0') {
    console.log(`smoke: ${pkg.version} ok (spark skipped)`)
  } else {
    const pub = await run(['pubkey'], home, timeoutMs)
    const key = pub.stdout.trim()
    if (pub.code !== 0 || !/^[0-9a-fA-F]{66}$/.test(key)) {
      console.error(pub.stderr)
      throw new Error(`pubkey failed (${pub.code}): ${key.slice(0, 120)}`)
    }
    const sealDir = join(home, 'seal')
    const phraseHash = createHash('sha256')
      .update(readFileSync(join(sealDir, 'phrase.enc')))
      .digest('hex')
    const unwrapHash = createHash('sha256')
      .update(readFileSync(join(sealDir, 'unwrap.key')))
      .digest('hex')
    const jsonPub = await run(['pubkey', '--json'], home, timeoutMs)
    if (jsonPub.code !== 0) {
      console.error(jsonPub.stderr)
      throw new Error(`pubkey --json failed (${jsonPub.code})`)
    }
    let info
    try {
      info = JSON.parse(jsonPub.stdout)
    } catch {
      throw new Error(`pubkey --json was not JSON: ${jsonPub.stdout.trim()}`)
    }
    if (info.spenderPublicKey !== key) {
      throw new Error('pubkey --json spenderPublicKey did not match pubkey')
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(info.spenderEvmAddress ?? '')) {
      throw new Error(
        `pubkey --json missing spenderEvmAddress: ${jsonPub.stdout.trim()}`,
      )
    }
    const status = await run(['status'], home, timeoutMs)
    if (status.code !== 0 || status.stdout.trim() !== jsonPub.stdout.trim()) {
      console.error(status.stderr)
      throw new Error(`status did not match pubkey --json: ${status.stdout.trim()}`)
    }
    const pubAgain = await run(['pubkey'], home, timeoutMs)
    if (pubAgain.code !== 0 || pubAgain.stdout.trim() !== key) {
      throw new Error('pubkey changed after status; the sealed seed did not stay')
    }
    const phraseHashAfter = createHash('sha256')
      .update(readFileSync(join(sealDir, 'phrase.enc')))
      .digest('hex')
    const unwrapHashAfter = createHash('sha256')
      .update(readFileSync(join(sealDir, 'unwrap.key')))
      .digest('hex')
    if (phraseHashAfter !== phraseHash || unwrapHashAfter !== unwrapHash) {
      throw new Error('the sealed seed files changed after pubkey --json and status')
    }
    const pullEvmBase = [
      'pull-evm',
      '--chain-id',
      '8453',
      '--token',
      '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      '--owner',
      '0x1111111111111111111111111111111111111111',
      '--recipient',
      '0x2222222222222222222222222222222222222222',
      '--amount',
      '1',
    ]
    const missingAllowed = await run(pullEvmBase, home, 30000)
    if (
      missingAllowed.code === 0 ||
      !/--allowed-recipient/.test(missingAllowed.stderr)
    ) {
      throw new Error(
        `pull-evm without --allowed-recipient should fail: ${missingAllowed.stderr.trim()}`,
      )
    }
    const missingKey = await run(
      [
        ...pullEvmBase,
        '--allowed-recipient',
        '0x2222222222222222222222222222222222222222',
      ],
      home,
      30000,
    )
    if (missingKey.code === 0 || !/--idempotency-key/.test(missingKey.stderr)) {
      throw new Error(
        `pull-evm without --idempotency-key should fail: ${missingKey.stderr.trim()}`,
      )
    }
    const foreignRecipient = await run(
      [
        ...pullEvmBase,
        '--allowed-recipient',
        '0x3333333333333333333333333333333333333333',
        '--idempotency-key',
        'smoke-foreign',
      ],
      home,
      30000,
    )
    if (
      foreignRecipient.code === 0 ||
      !/not on the allowed payout set/.test(foreignRecipient.stderr)
    ) {
      throw new Error(
        `pull-evm with a recipient Nest did not name should fail: ${foreignRecipient.stderr.trim()}`,
      )
    }
    console.log(
      `smoke: ${pkg.version} version, pubkey, spenderEvmAddress, seal, and pull-evm recipient checks ok`,
    )
  }
} catch (error) {
  console.error(`[smoke-bin] ${error && error.message ? error.message : error}`)
  process.exitCode = 1
} finally {
  rmSync(home, { recursive: true, force: true })
}

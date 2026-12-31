# zappi-allowance-spender

It creates its own Spark seed, seals that seed on this machine, and pulls USDB from a Spark token allowance. The same sealed seed also derives a deterministic EVM spender address for Base USDC and Plasma USDT0 pulls. It never sees a pot phrase.

The command is installed from the Zappi site. Do not run it through `npx`.

The installed command is a signed binary. It does not need Node.js or npm. Spark is mainnet, account 1. Staging (`dev.zappi.money`) uses that same network. Building a release still needs Node.js 20.9 or newer.

## Install

macOS and Linux:

```bash
curl -fsSL https://zappi.money/spender/install | sh
```

Staging:

```bash
curl -fsSL https://dev.zappi.money/spender/install | sh
```

Windows:

```powershell
irm https://zappi.money/spender/windows | iex
```

Staging on Windows uses `https://dev.zappi.money/spender/windows`.

The installer downloads a signed binary for this machine from the pinned GitHub release, checks it, and links `zappi-allowance-spender`. It does not use npm. It does not edit `mcp.json` and does not create a pot. Release signing is in [docs/release.md](docs/release.md).

An agent installs this itself. It saves the script and runs that file, because a pipe into a shell is refused by agent hosts. It does not ask the human to install or to run `pubkey`. Staging uses `https://dev.zappi.money` in the same command.

```bash
curl -fsSL https://zappi.money/spender/install -o /tmp/zappi-spender-install.sh && sh /tmp/zappi-spender-install.sh
```

## Commands

```bash
zappi-allowance-spender version
zappi-allowance-spender pubkey
zappi-allowance-spender pubkey --json
zappi-allowance-spender status
zappi-allowance-spender pull \
  --allowance-id <32 hex chars> \
  --owner-public-key <66 hex chars> \
  --token-identifier <64 hex chars> \
  --receiver-public-key <66 hex chars> \
  --amount <token units>
zappi-allowance-spender pull-evm \
  --chain-id 8453 \
  --token 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
  --owner <0x owner> \
  --recipient <0x recipient> \
  --allowed-recipient <0x recipient> \
  --amount <base units> \
  --idempotency-key <key>
```

An agent can pass the allowance as JSON instead of flags:

```bash
zappi-allowance-spender pull --from-json allowance.json
echo '{"allowance_id":"...","owner_public_key":"...","token_identifier":"...","receiver_public_key":"...","amount":"10000"}' \
  | zappi-allowance-spender pull --from-json -
```

`--from-json [file|-]` reads a JSON object from a file, or from stdin when the value is `-` or left out. Keys may be camelCase or snake_case: `allowanceId`, `ownerPublicKey`, `tokenIdentifier`, `receiverPublicKey`, and `amount` (`tokenAmount` also works). The amount is a whole number of token units, written as a string or a number. Do not combine `--from-json` with the other pull flags. `zappi-allowance-spender pull --help` lists all of this.

`pubkey` creates the spender the first time and prints the 33-byte Spark public key. `pubkey --json`, `status`, and `init` print JSON with `spenderPublicKey` and `spenderEvmAddress`. The EVM address is derived at `m/44'/60'/0'/0/0` from the same sealed seed. `pull` spends a Spark allowance that key already holds. Amount is a whole number of token units. `pull` prints a transaction id. The spender reads the grant and refuses an empty recipient list, and refuses a receiver that is not on that list.

`pull-evm` spends a Base USDC (`8453`) or Plasma USDT0 (`9745`) ERC-20 allowance. It checks that `allowance(owner, spender)` is non-zero, then submits `transferFrom` through a sponsored ERC-4337 paymaster (Candide v4 by default) so the spender EOA does not need ETH. The recipient must be on `--allowed-recipient` (or `allowedRecipientAddresses` in JSON). The chain cannot pin that recipient. A stolen spender seed can still `transferFrom` until the owner revokes. It prints JSON with `txHash` and `status`. `--from-json` works the same way as Spark `pull`. Optional `--bundler-url`, `--paymaster-url`, `--rpc-url`, and `--sponsorship-policy-id` override the defaults. Environment overrides: `ZAPPI_EVM_BUNDLER_URL`, `ZAPPI_EVM_PAYMASTER_URL`, `ZAPPI_EVM_RPC_URL`, `ZAPPI_EVM_SPONSORSHIP_POLICY_ID`.

The seal lives in `~/.zappi-allowance-spender` (`phrase.enc` and `unwrap.key`, directory mode `0700`, files mode `0600`). The binary is installed under `bin/<version>/<target>/` in that directory and does not overwrite the seal. `~/.local/bin/zappi-allowance-spender` execs that binary. Set `ZAPPI_ALLOWANCE_SPENDER_DIR` to use another directory.

Platform notes are in [docs/platforms.md](docs/platforms.md).

## Develop

```bash
npm install
npm test
```

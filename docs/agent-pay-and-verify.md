# Agent Key payments and verification

Use public addresses and transaction IDs to check a grant or payment. An optional local signer can [pay from a grant](#pay-from-an-agent-grant) with a separate working key. The read commands never require a secret.

## Start from the repository

Use Node.js 22.16 or newer. From the [AIBRC repository](https://github.com/aibrc-code/aibrc) root, install the locked dependencies and build once.

```sh
npm ci --ignore-scripts
npm run build
node tools/agent-cli/cli.mjs --help
```

For a first offline exercise, run these [examples](../examples/README.md). They encode and decode synthetic Signet instructions, without creating a Bitcoin transaction.

```sh
node examples/agent-key-delegate.mjs
node examples/agent-key-transfer-for.mjs
node examples/agent-key-revoke.mjs
```

The reader itself uses Bitcoin mainnet. Replace `AGENT_ADDRESS`, `OWNER_ADDRESS` and `TXID` below with public values. Never provide a wallet secret or a recovery phrase.

## Read the grant

An owner selects an Agent's working address, an AIBRC asset, a cumulative cap and an expiry height. The owner signs the grant in a compatible wallet or application. The Agent controls a separate working address. A grant covers one token and does not authorize spending the owner's BTC. Keep fee funds separate from valuable assets. The BTC output list identifies no coin as safe for fees. Public Bitcoin data alone cannot rule out inscriptions, runes or delivery outputs. Granting a limit does not reserve tokens.

```sh
node tools/agent-cli/cli.mjs status --agent AGENT_ADDRESS
node tools/agent-cli/cli.mjs status --agent AGENT_ADDRESS --light --owner OWNER_ADDRESS
```

The first command lists confirmed BTC outputs reported unspent by the data source. These satoshis belong to the working address. They do not measure its token allowance. The second command also estimates the grants between this owner and Agent from their confirmed histories.

For example, a grant permits 100 base units. A delegated payment names two outputs for 15 and 12 units. With sufficient funds the remaining allowance would be 73. If the owner's ordinary balance was insufficient at execution, the indexer can instead report `NO_OP`, zero spent and 100 remaining. Never issue a second payment just because a result is missing.

## Check one transaction

```sh
node tools/agent-cli/cli.mjs verify --txid TXID
node tools/agent-cli/cli.mjs verify --txid TXID --cross-check https://blockstream.info/api
node tools/agent-cli/cli.mjs verify --txid TXID --light
```

Use the transaction ID of the grant, revocation or payment itself. A grant ID identifies a particular authorization. It cannot replace a transaction ID. To estimate the effect of an owner-wide revocation on one Agent, add `--light --agent AGENT_ADDRESS`.

| JSON field | What it tells you |
| --- | --- |
| `chain` | Bitcoin inclusion, block coordinates, confirmation count, decoded instruction, selected authorization input, output addresses, actual sats and requested token amounts. |
| `estimate` | Optional model of confirmed actions between two addresses. It assumes that the asset exists and the owner had a positive balance at creation and sufficient ordinary funds for each payment. |
| `settled` | The local reference indexer's result at the same tip and activation record. Without an indexer this field is always `UNKNOWN_WITHOUT_INDEXER`. |

1. Read the original bytes and check the transaction ID. For a confirmed transaction, check the block header hash, Merkle path and zero-based position against the source's block at that height. This checks inclusion against that header. A Bitcoin node validates consensus, witnesses and chain selection.
2. Find the authorization input by its index in the instruction. Use that input's previous locking script to identify the account. P2TR key-path inputs can use DEFAULT or ALL. P2WPKH uses ALL. The reader checks the protocol's signature-shape rules. It does not verify Bitcoin signatures.
3. For `delegate`, `revoke` and `revoke_all`, every input must spend the same locking script. For `transfer_for` another input may pay the Bitcoin fee. The selected input still identifies the Agent.
4. Follow the recipient output indexes. A delegated transfer can allocate to multiple outputs. Report each actual satoshi value. The transfer page's 546 sats is a wallet convention. Supported scripts and Bitcoin relay policy still matter. Token amounts use integer base-unit strings, with eight display decimals.
5. Check the grant ID, asset, recipients and amounts against the intended payment. A grant confirmed at height H becomes usable at H + 1 and remains usable through the expiry block, subject to revocation, replacement, remaining allowance and balance. The Agent output need not be spent to use the grant.

## Check the protocol result

[Run the reference indexer](run-indexer.md) with your own Bitcoin Core, synchronize it and start its local query service. Use an index built with the same activation record. Use `serve-agent` explicitly. It exposes only the two Agent Key reads and requires a loopback listener. The ordinary `serve` command keeps its existing routes. Use different ports if running both services.

```sh
node packages/indexer/dist/cli.js serve-agent --config ./indexer.json
```

Then use a second terminal from the same repository root.

```sh
node tools/agent-cli/cli.mjs status --agent AGENT_ADDRESS --indexer http://127.0.0.1:8787
node tools/agent-cli/cli.mjs verify --txid TXID --indexer http://127.0.0.1:8787
```

For each stored grant, read the three numbers together. A revoked or exhausted grant can leave the list. Check its own transaction to see what happened.

| Field | Example in base units | Meaning |
| --- | ---: | --- |
| `remaining` | 73 | Unspent grant allowance |
| `ownerBalance` | 44 | Owner's ordinary balance of this asset at the same checkpoint |
| `nextBlockLimit` | 44 | Maximum at the next block if nothing else changes |

For an eligible grant the limit is the smaller of the remaining allowance and ordinary balance. A grant that expires at the current tip has a next-block limit of zero. New spends, revocation or a chain change can alter this projection. The estimate never claims a verified balance.

For a payment, report delivery only for an `APPLIED` result with matching identity and allocations. Compare `remainingBefore`, `remainingAfter` and `actualSpent`. For `NO_OP`, read `failureReason`. A Bitcoin fee may still have been paid. `UNKNOWN` is an unresolved lookup. After a reorganization, read the original transaction again.

## Pay from an Agent grant

A local Agent can construct a delegated transfer, have its own working key sign the transaction, submit the bytes directly to Bitcoin and check the result. The owner's wallet signs the grant. It does not sign each payment. The signer runs on the operator's machine. No AiBTC account, hosted service or MCP tool is part of this payment path.

Use the [read-only commands](#read-the-grant) without a signer. Payments require a synchronized local indexer, an approved fee source and a protected signer. The light estimate cannot authorize spending.

**Give the Agent a small allowance and a short expiry.** If the Agent can write files as the signer user, it can change local limits or the program. Only the on-chain grant and the funds in the working wallet remain independent limits in that setup.

### 1. Create a working address locally

This optional package requires a Unix system with a private local filesystem and Unix sockets. Install its locked dependencies separately after the repository build.

```sh
npm ci --prefix tools/agent-cli/signer --ignore-scripts
node tools/agent-cli/signer/local.mjs --help
```

Run the signer as a dedicated OS user. Give the AI access only to the payment socket. The AI must not have write access to the policy, signer code, dependencies, index configuration or secret manager. A second process under the same unrestricted login is not a security boundary.

In the commands below, set `AGENT_DIR` to a **new absolute directory** outside the checkout and `AGENT_SOCKET` to an absolute socket path in a separate protected directory. `unlock-source` stands for a local secret manager command you supply. It pipes the same high-entropy unlock value to each command as a single line of 16–1,024 bytes. Never paste a secret into a prompt, a command argument or an example.

```sh
unlock-source | node tools/agent-cli/signer/local.mjs init --dir "$AGENT_DIR" --type p2tr
```

The key is generated locally. Choose `p2tr` for a bc1p key-path address or `p2wpkh` for a bc1q address. Initialization returns only the network, type and public address. The private working key is encrypted in `agent.sqlite`. Keep the unlock value separate. Losing either one can make the fee funds inaccessible. Stop the signer before making a protected backup. Never operate two copies of the vault or roll back its journal.

### 2. Set the grant and fee policy

The owner grants this exact address a limited amount of **one AIBRC asset** in a compatible wallet or application. Verify the grant TXID to obtain the grant ID. Supply a small, separate BTC fee budget to the same working address. Confirm the specific funding outputs are free of other assets before approving them. A public BTC balance alone cannot prove that.

Create `policy.json` in the private directory with mode 0600 as the signer user. The fields below are placeholders. The grant ID, asset ID and each funding TXID use 64 lowercase hexadecimal characters. A funding outpoint ends with a colon and its zero-based output index.

```json
{
  "agent": "AGENT_ADDRESS",
  "owner": "OWNER_ADDRESS",
  "assetId": "ASSET_ID",
  "grantId": "GRANT_ID",
  "recipients": ["RECIPIENT_ADDRESS"],
  "maxAmount": "2.50",
  "maxFeeRate": 20,
  "maxFeeSats": 3000,
  "feeOutpoints": ["FUNDING_TXID:0"],
  "reuseChange": false,
  "indexer": "http://127.0.0.1:8787",
  "btcApi": "https://mempool.space/api"
}
```

- The local recipient list and per-payment cap are additional operator controls. AIP-0001 itself has a cumulative cap and expiry. Any caller with socket access may request multiple payments within the limits.
- `maxAmount` and `--amount` are decimal **tokens**, with up to eight decimals. One token is 100,000,000 base units. The fee rate is a positive integer in sat/vB. The default fee limits are 50 sat/vB and 10,000 sats per payment if omitted. The operator can change the policy, the AI cannot override the limits in a payment request.
- The signer selects confirmed, unspent, approved coins belonging to its own script. Automatic selection skips coins of 1,000 sats or less. Repeating `--utxo TXID:VOUT` selects exact approved inputs, including small ones. With `reuseChange` enabled, confirmed change from the last resolved payment is also eligible after its origin and unspent status are checked.
- The operator chooses a trusted Esplora service. Optional `crossCheck` names a second service for reads only. Broadcast uses only `btcApi`. Keep `indexer` on loopback. Public data sources see queries and the network address.

### 3. Start the services

Start [the local indexer](#check-the-protocol-result) with `serve-agent`. Then start the signer in its own protected session. For separate OS users, set `AGENT_GID` to a dedicated numeric local group shared with the AI user. The socket directory must belong to the signer, allow that group to traverse it and deny group and other writes. Keep the private vault directory at 0700.

```sh
unlock-source | node tools/agent-cli/signer/local.mjs serve --dir "$AGENT_DIR" --socket "$AGENT_SOCKET" --socket-gid "$AGENT_GID"
```

Omit `--socket-gid` for an owner-only socket. The signer reports READY after unlocking and checking its policy. It reads the operator policy again before signing. Use a single vault and a single service. Protect the AI's access to the socket as spending authority.

### 4. Preview, then explicitly submit

The AI needs only the socket and public payment terms. A preview runs the checks and returns a proposed TXID, fee, outputs, token quantity and change. No signature is created. Replace all placeholders.

```sh
node tools/agent-cli/cli.mjs pay --socket "$AGENT_SOCKET" --grant-id GRANT_ID --to RECIPIENT_ADDRESS --amount 1.25 --fee-rate 2
```

The signer checks the original grant and operator policy, indexer snapshot, current allowance, ordinary owner balance and the next block against expiry. Its single-recipient layout sends 546 sats to the recipient, writes one transfer_for instruction and returns any change to the working address. If a change output would be below 546 sats, the remaining sats go to the fee within the configured limits. The preview is not a reservation. The signer rebuilds and checks the payment at submission.

**Only when authorized to pay**, add `--broadcast --request-id STABLE_ID` to the preview command. Assign one unique, nonsecret ID to each business payment and persist it before calling the tool. Use the same ID and terms for retries. Never use a new ID to work around an uncertain result. A transaction confirmed after expiry may cost a fee even if the delegated payment does not execute.

Before sending, the signer checks the unsigned instructions, signs and decodes the result. It commits the request, reserved inputs and an encrypted copy of the complete signed transaction together. It never exposes those bytes to the Agent. A repeated pay request with the same ID only reads the journal.

### 5. Reconcile the original payment

```sh
node tools/agent-cli/cli.mjs reconcile --socket "$AGENT_SOCKET" --request-id STABLE_ID
node tools/agent-cli/cli.mjs verify --txid TXID --indexer http://127.0.0.1:8787
```

| Result | Meaning |
| --- | --- |
| PREVIEW | A proposed transaction only. No payment has been sent. |
| SUBMITTED | The Bitcoin service returned the expected TXID. Wait for confirmation. |
| BROADCAST_UNKNOWN or a broken connection | The submission outcome is uncertain. Reconcile the original request ID. |
| UNCONFIRMED or UNRESOLVED | The transaction or protocol evidence is not ready. Keep the original request. |
| REORG_PENDING | The old block is no longer current. Reconcile the original ID at its new position. |
| RETURN_CONFIRMED | An owner return spent a shared input. No token delivery is established by this result. |
| APPLIED | The synchronized indexer recorded matching allocations. Check the receipt and block. |
| NO_OP | The instruction had no payment effect. The BTC outputs and miner fee can still have been spent. |

Use the same request ID after a crash or a reorganization. Use `verify` with the TXID to inspect a transaction. Use `reconcile` with the original request ID to update the signer’s local record. Neither command sends a transaction by default. If the transaction confirms in a different block, the signer checks the new position and indexed outcome. A prior APPLIED result can change. While the original is unresolved, new payments remain on hold.

### 6. Recover a dropped payment

While the transaction is visible in the mempool, wait for confirmation. An Agent with access to the payment socket can request an exact retry by adding `--rebroadcast` to `reconcile`. This requires no additional owner unlock. The signer rechecks the payment before sending.

```sh
node tools/agent-cli/cli.mjs reconcile --socket "$AGENT_SOCKET" --request-id STABLE_ID --rebroadcast
```

This can send the original signed bytes again. The signer checks that all configured sources report both the original transaction and its status missing, the inputs remain unspent and the grant, balance, expiry and policy still permit the payment. It preserves the original signatures, fee and TXID. A timeout, rate limit, partial answer or conflicting evidence cannot authorize a retry. An old journal created without the signed bytes can still confirm a payment or support an owner return. It cannot regenerate a missing signature.

A low fee can keep the original transaction out of a block. The tool does not increase fees automatically. An unresolved transaction, a stale snapshot or an expired grant never releases an input by itself.

## Return BTC to the owner

Only the unlocked signer operator can issue this command. The Agent socket has no return command. The destination must match the policy's owner address and the owner bound to this vault. Use a separate vault for another owner. The first payment or return binds the vault. On older vaults, verify the policy and the owner address independently before first use.

Select only known fee outputs listed in `feeOutpoints`. To return confirmed change, first add its exact `TXID:VOUT` to `feeOutpoints`, even if `reuseChange` is enabled. That setting applies only to subsequent payments. Repeat `--utxo` for additional approved inputs. The transaction pays one owner output after the miner fee. It contains no AIBRC instruction. The following command previews a return of unreserved BTC.

```sh
unlock-source | node tools/agent-cli/signer/local.mjs return-btc --dir "$AGENT_DIR" --confirm-owner OWNER_ADDRESS --request-id RETURN_ID --utxo FUNDING_TXID:VOUT --fee-rate 3
```

To resolve a missing payment, add `--resolve-request STABLE_ID` to the preview. Select only unspent fee inputs from that exact payment. If the payment is still visible, wait. Verify the destination and fee. The owner must add `--broadcast` explicitly to submit. A submitted return holds the selected inputs and blocks resending the competing payment. It does not establish which transaction will confirm.

```sh
unlock-source | node tools/agent-cli/signer/local.mjs return-check --dir "$AGENT_DIR" --request-id RETURN_ID --config ./indexer.json
```

Use the synchronized indexer's local configuration for the block check. If a return itself is missing, the owner can add `--rebroadcast` to return-check to resend the same bytes. If the original payment confirms first, reconcile it under its own ID. Only a confirmed return that spends an input of the pending payment, verified at its block against the local index, can mark that payment RETURN_CONFIRMED. Returning unrelated BTC cannot resolve the payment. An owner return resolves the BTC conflict, not a token delivery. After a reorganization, recheck both IDs before acting.

## Data sources and limits

By default the reader sends GET requests to `https://mempool.space/api`. Select another [Esplora-compatible source](https://github.com/Blockstream/esplora/blob/master/API.md) with `--btc-api`. A second source is optional. Each operator sees the queries and network address. For privacy use your own Esplora service. A Bitcoin Core JSON-RPC port does not speak this API.

Light mode uses at most ten pages of 25 confirmed transactions per address. Missing pages, an uncertain pre-state or an unresolved grant give an unknown estimate. It never produces a verified balance or a protocol state hash. A provider can omit evidence. For independent state, replay Bitcoin blocks with your own indexer.

For an active address with more than 250 confirmed transactions, use the local indexer. A change of tip, a bad proof, conflicting sources, a timeout or a rate limit stops the query. Check the original transaction again later. Amounts and fees in this guide are illustrative. [AIP-0001](../proposals/AIP-0001-delegation-v1.md) defines the rules.

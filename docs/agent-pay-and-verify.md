# Check an Agent Key grant or payment

Give an AI a public Agent address to check its grants, or a Bitcoin transaction ID to check a payment. The reader uses public data. It has no key input, signing function or broadcast command.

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

## Data sources and limits

By default the reader sends GET requests to `https://mempool.space/api`. Select another [Esplora-compatible source](https://github.com/Blockstream/esplora/blob/master/API.md) with `--btc-api`. A second source is optional. Each operator sees the queries and network address. For privacy use your own Esplora service. A Bitcoin Core JSON-RPC port does not speak this API.

Light mode uses at most ten pages of 25 confirmed transactions per address. Missing pages, an uncertain pre-state or an unresolved grant give an unknown estimate. It never produces a verified balance or a protocol state hash. A provider can omit evidence. For independent state, replay Bitcoin blocks with your own indexer.

A change of tip, a bad proof, conflicting sources, a timeout or a rate limit stops the query. Check the original transaction again later. Amounts and fees in this guide are illustrative. [AIP-0001](../proposals/AIP-0001-delegation-v1.md) defines the rules.

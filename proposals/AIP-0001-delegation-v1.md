# AIP-0001 — Delegation v1 / Agent Key

**Active on Bitcoin mainnet (v4.3).** The [mainnet activation record](../README.md#activation-context) sets `k1`, the first Bitcoin block height at which Agent Key applies. Verify the network and rule digests before replay.

## Scope and notation

An owner can grant an Agent authority to transfer one AIBRC asset, up to a total allowance and within a range of Bitcoin block heights. The Agent signs delegated payments with its own key. The owner signs grants, individual revocations and owner-wide revocations with the owner's key. Authority changes only through transactions in verified canonical blocks.

The owner is `A`, the Agent is `B`, the network's activation height is `K`, a grant's creation height is `H`, and the height of the transaction under evaluation is `h`. The grant's inclusive last spending height is `expiry`. The owner's epoch is `E`, and the grant group's revision is `G`. A group is keyed by (owner account, Agent account, complete asset ID) within one network.

A grant applies only to the selected AIBRC asset and only to the owner's balance. The recipient can be any supported output, including the owner or the Agent. Version 1 of Agent Key has a finite total cap and a required expiry. Recipient whitelists, periodic limits, price constraints and delegation of native BTC are outside this authority. An Agent cannot re-delegate the owner's allowance. It can grant authority over its own asset balance as an owner. Ordinary [wire version 1](../spec/AIBRC_PROTOCOL_V0.25.md) instructions retain their existing rules.

## Wire format

The common envelope is 9 bytes, excluding any Bitcoin script push prefix. Fixed-width unsigned integers are big-endian. Variable-width unsigned integers are shortest-form ULEB128. Identifiers are original 32-byte values.

| Offset | Bytes | Field | Value |
| ---: | ---: | --- | --- |
| 0 | 4 | Magic | `41 49 42 52` (`AIBR`) |
| 4 | 1 | Wire version | `02` for these instructions |
| 5 | 1 | Network | `00` mainnet, `01` testnet, `02` signet, `03` regtest |
| 6 | 1 | Opcode | `03` through `06`, as listed below |
| 7 | 2 | Body length | Exact byte count after the 9-byte envelope |

On wire version 1, Deploy and Transfer keep their opcodes `01` and `02`. Table sizes below are for the whole pushed payload.

| Operation | Opcode | Body, in byte order | Total bytes |
| --- | ---: | --- | --- |
| `delegate` | `03` | Owner input index `u16`, full asset ID (32 B), Agent output index ULEB128(`u16`, 1–3 B for a valid encoding), total cap ULEB128(`u128`, 1–19 B for a valid encoding), `expiry` `u32`, `expectedContext` (11 B, no length prefix) | 60–80 |
| `revoke` | `04` | Owner input index `u16`, full grant ID (32 B) | 43 |
| `transfer_for` | `05` | Agent input index `u16`, allocation count `u8`, full grant ID (32 B), then that many (receiver output index ULEB128(`u16`), amount ULEB128(`u128`)) pairs | 44 B fixed, at least 46 B overall |
| `revoke_all` | `06` | Owner input index `u16` | 11 |

A delegated payment has 1–25 allocations. A valid allocation pair consumes 2–22 bytes. The 80-byte relay-compatibility profile leaves 36 bytes after the fixed 44 on a delegated payment. Pairs of 2, 5 and 22 bytes fit 18, 7 and 1 times respectively. The protocol limit is 480 bytes. The 80/81 boundary selects a relay profile, and 480/481 is the parser boundary.

### Unsigned integer decoding

Read the low seven bits of each byte into shifts 0, 7, 14 and so on. The high bit requests another byte. Check end of input before each fetch. If there is no next byte, return `TRUNCATED_PAYLOAD`. Before accumulating the fetched low bits, reject nonzero low bits at a shift of at least 128 with the field's overflow reason.

On a terminal byte, a zero low group after the first byte gives `NON_CANONICAL_INTEGER`. After this shortest-form check, reject an accumulated value above the field maximum with its overflow reason. When the high bit is set, advance the shift by seven. A shift above 133 then gives the field's overflow reason.

The checks on the twentieth byte are observable. Nineteen continuation bytes followed by end of input give `TRUNCATED_PAYLOAD`. On byte 20, nonzero low bits give the field's overflow reason, a terminal zero gives `NON_CANONICAL_INTEGER`, and a continuing zero group (`80`) gives the field's overflow reason. Additional trailing bytes cannot change that result. An output index uses `RECEIVER_OUTPUT_INDEX_OUT_OF_RANGE` as its overflow reason, both when selecting the Agent output and when selecting a payment receiver. A cap or amount uses `U128_OVERFLOW`. A shortest-form zero decodes successfully, with the semantic `ZERO_AMOUNT` check later.

## Activation and available data

Use `k1` for K. [AIP-0009](AIP-0009-delivery-output.md) activates independently at `k9`. From that height, when an ordinary transaction spends delivery outputs, credit each original owner's address balance before evaluating the instruction. A grant can therefore use the returned balance for its positive-balance check. A payment can spend only the owner's available ordinary units under the grant. The grant never authorizes a Bitcoin spend. The earliest payment remains the block following the grant.

Evaluate wire version 2 at the transaction's actual canonical block height. If `K` is unassigned or `h < K`, a version 2 envelope that passes the earlier checks returns `NO_OP / UNKNOWN_VERSION` without parsing its operation or body. When `h >= K`, apply the rules for the activated version. Below `K`, earlier blocks and their version 1 serialization, rollback data and result shapes retain their existing interpretation. A transaction broadcast before `K` and confirmed on or after `K` is evaluated at its confirmation height. Evaluation is never retroactive.

An interpreter faced with an activated version it cannot interpret returns `NEEDS_UPGRADE` and holds its last verified chain head. An interpreter that knows an activation at `K` and cannot interpret the activated version cannot verify beyond `K - 1`, even if the block at `K` has no version 2 messages. A result or snapshot is bound to its network, rule identity and verified chain coordinate. A consumer must reject an incompatible rule identity.

Where the canonical block, verified previous outputs or applicable version and rule identity data are unavailable, hold the last verified head. Leave the unresolved results unknown, and retry from the same block when the data is available. Do not commit part of the block or emit a transaction-level `NO_OP` for missing data. An unfamiliar version byte in a payload does not itself mean evidence is missing.

## Validation order

Use the following order and report the first failure. Different causes at later steps do not override an earlier result.

### Extraction and decoding

| Step | Check and outcome |
| --- | --- |
| 0.0 | If the extractor returns at least one normal AIBRC payload (`payloads.length > 0`), require the verified previous output of every ordinary input to the transaction before evaluating 0.1. If any is missing, stop before committing the block. For a proven coinbase input there is no previous output. A verified empty script is known data. Either, when selected as an authorization input and the earlier checks pass, gives `UNSUPPORTED_SCRIPT` at 1.1. |
| 0.1 | Use the [version 1 marker extractor](../spec/AIBRC_PROTOCOL_V0.25.md#2-marker-discovery). Two or more recognized markers, including recognized malformed ones, give `DUPLICATE_STATE_INSTRUCTION`. Zero recognized markers give `NOT_AIBRC`. For a sole malformed marker, return `NON_MINIMAL_PUSH`, `PUSH_LENGTH_MISMATCH` or `TRAILING_SCRIPT_OPERATION` in extractor order. A transaction with only recognizable malformed markers proceeds directly to this step without fetching previous outputs, before and after activation. |
| 0.2 | On a single normal push, check the magic, actual minimum header length, 480-byte hard limit, network and activated version, in that order. A bad magic gives `NOT_AIBRC`, a truncated header gives `TRUNCATED_PAYLOAD`, excess size gives `PAYLOAD_TOO_LARGE`, and an unknown or foreign network gives `UNKNOWN_NETWORK`. Apply the activation and upgrade outcomes above before reading the operation or body. |
| 0.3 | On activated, supported version 2, check the opcode before comparing the declared and actual body lengths. Return `UNKNOWN_OPCODE` or `LENGTH_MISMATCH` respectively. Require the entire operation's fixed prefix before examining later fields. For a payment the prefix is 35 body bytes, including the allocation count and ID. A short prefix gives `TRUNCATED_PAYLOAD` even if an observed count is zero. An intact prefix then gives `EMPTY_ALLOCATIONS` for 0 and `TOO_MANY_ALLOCATIONS` above 25. |
| 0.4 | Decode the remaining fields in wire order, and allocations in their original order. A missing required byte gives `TRUNCATED_PAYLOAD`. Use the ULEB128 precedence above. After all defined fields have been read, additional body bytes give `LENGTH_MISMATCH`. |

Example at step 0.0. A grant transaction has three ordinary inputs. The selected input is qualified, the second input's verified script is different, and the third input's previous output is missing. The head stays at the previous block and the transaction has no recorded first reason. Once the third input is verified, replay the block in original order. Step 1.2 then gives `MANAGEMENT_INPUT_SCRIPT_MISMATCH` after 1.1 passes, retaining the transaction's pre-state and continuing to later transactions.

### Authorizing input

Bitcoin validates the original transaction and signatures. Apply the shared [account derivation and authorization rules](../spec/AIBRC_PROTOCOL_V0.25.md#6-account-and-authorization-rules) to the verified previous-output script of the selected input. The request has no self-declared owner or Agent address.

1. **1.1, all four operations.** A missing selected input gives `INVALID_AUTH_INPUT`. A previous-output script outside native P2TR or P2WPKH gives `UNSUPPORTED_SCRIPT`. A supported selected input must use P2TR key path with DEFAULT or ALL, or P2WPKH with ALL. Ineligible witness or signature shapes, including P2TR script path and NONE, SINGLE or ANYONECANPAY, give `UNSUPPORTED_SIGHASH`. Other inputs are validated by Bitcoin without repeating this witness eligibility test. Relaying an already signed transaction does not change its signing account.
2. **1.2, management operations.** For `delegate`, `revoke` and `revoke_all`, compare every input's verified previous-output `scriptPubKey` byte for byte to the selected input's verified script. A difference gives `MANAGEMENT_INPUT_SCRIPT_MISMATCH`, before asset, grant, epoch, expiry or revision checks. An input from a different script is ineligible even if the same wallet controls it or all inputs have valid signatures. Skip 1.2 for `transfer_for`. Its selected input still identifies the Agent, and another party may fund its Bitcoin fee.

The Agent-designating output of a grant specifies a supported account. The 330 satoshi example is not a protocol minimum. The Bitcoin output belongs to the Agent. Spending it, including within its creation block, does not change the grant. A later delegated payment can select another qualified input for that account. Account identity is the identifier derived from the exact script. Distinct scripts are not grouped because the same person controls them.

## Grant identity and state

Maintain a full 32-byte current owner epoch `E` and a full 32-byte group revision `G`. A missing entry has 32 zero bytes as its initial value. The grant itself stores its complete ID, owner, Agent, asset, cap, remaining amount, creation height, expiry and the owner's full epoch at creation (`grantE`).

### Tagged hashes

For any tag `t`, define `TH(t, m) = SHA256(SHA256(UTF8(t)) || SHA256(UTF8(t)) || m)`. Concatenate original fixed-width bytes. `N` is the one-byte network code. Owner, Agent, asset ID, confirmed block hash and confirmed stripped transaction ID each occupy 32 bytes. Decode the block hash and txid from their conventional display order without reversing bytes or concatenating ASCII hex. Use the actual canonical block containing the operation. The grant ID uses the confirmed stripped txid, excluding witness, outpoints, the confirmation height and the block hash from its preimage.

```text
grantId = TH("AIBRC/grant/v1", N || confirmedGrantTxid || 0x00 || owner || assetId)
newE    = TH("AIBRC/owner-epoch/v1", N || owner || blockHash || confirmedTxid)
newG    = TH("AIBRC/group-revision/v1", N || owner || agent || assetId || blockHash || confirmedTxid)
expectedContext = first11(TH("AIBRC/expected-context/v1", N || owner || agent || assetId || currentE || currentG || u128be(currentRemaining)))
```

The `0x00` is the ordinal of the transaction's only effective state instruction. It is fixed for each transaction, independent of its block `txIndex`. The transaction ID commits to the grant terms and the output naming the Agent. The delegate body carries the complete asset ID, with no fallback to a different asset found by position. A grant ID again derived from the same transaction on the winning branch stays the same if the transaction applies. Its creation height and new group revision come from the new position. Changed pre-state can make the same transaction a no-op. Two different stripped transactions, even if they spend a common outpoint, are different grant material.

### Context commitment

`currentRemaining` is the remaining amount of the group's stored grant in the pre-state, provided that `grantE` equals the full current epoch. Use this amount for current-epoch records that are too early to spend or have expired as well. Use zero, encoded as 16 `00` bytes in the preimage, whenever the group's pre-state contains no stored row whose `grantE` equals the current epoch. Examples include a group that has never had a grant, a current-epoch grant that was exhausted or revoked, a group with only an old-epoch row, and a group whose old-epoch row was removed by cleanup. A stored record has a positive remaining amount.

Encode this context amount as exactly 16 big-endian bytes, with zero padding at the left. It is a hash preimage field. Cap and payment amounts on the wire use ULEB128. The context message is `1 + 5 × 32 + 16 = 177` bytes, or 241 bytes with both tag hashes. The grant carries the first 11 raw digest bytes, including for an initial group. There is no bypass value. A mismatch of the committed epoch, revision or remaining amount gives `GRANT_CONTEXT_MISMATCH`. This is an 88-bit truncated binding. It allows collisions and does not establish when a signature was made. A future confirming block unknown at signing time also leaves the new revision or epoch unknown. A grant depending on a prior update must bind the state after that update, and independent groups can advance in one block.

## Operations

### Delegation

After the structural and input checks, evaluate these conditions in order.

| Step | Condition | First reason on failure |
| --- | --- | --- |
| 2.1 | Full asset ID exists | `UNKNOWN_ASSET` |
| 2.2 | The Agent output exists, is not an OP_RETURN, and uses a supported script | `INVALID_AGENT_OUTPUT` for an absent or OP_RETURN output. `UNSUPPORTED_SCRIPT` for another unsupported script |
| 2.3 | Owner and Agent account identifiers differ | `SELF_GRANT` |
| 2.4 | Cap is positive | `ZERO_AMOUNT` |
| 2.5 | Owner's balance of the asset is positive | `ZERO_OWNER_BALANCE` |
| 2.6 | `expiry >= H + 1` | `GRANT_EXPIRY_TOO_EARLY` |
| 2.7 | The 11-byte commitment matches the pre-state of the group | `GRANT_CONTEXT_MISMATCH` |

Use wide arithmetic for `H + 1`. No `u32` expiry is eligible when `H = 4294967295`. There is no perpetual expiry value, optional start height, expiry sweep or independent deadline for submitting a management transaction. The eligible spending interval is `H + 1 <= h <= expiry`. A newly established grant cannot be used within its confirmation block. The expiry block itself is eligible.

A successful grant replaces the group's stored instance, if any, at its exact transaction position. Its cap and remaining amount both start at the newly signed cap. The old spent amount is not carried forward, and the current epoch is stored as `grantE`. Write the group's `newG`. A grant reserves no units, and its cap may exceed the balance when it is made. A rejected replacement preserves the old record and the pre-state in full. If two competing grants with caps of 100 and 20 spend different Bitcoin inputs and bind the same pre-state, the first successful one changes the revision and the later commitment fails.

### Individual revocation

After the structural and input checks, look up the full grant ID (3.1). Return `UNKNOWN_GRANT` if absent. Compare the signing account to the record's owner (3.2). Return `NOT_GRANT_OWNER` on mismatch. Then compare the stored grant epoch to the owner's current epoch (3.3).

- For the current epoch, remove the record and write the group's `newG`. This also revokes a current-epoch record that has naturally expired.
- For an old epoch, apply cleanup. Remove only that grant record and any current lookup entry that still names it. Set the result's `cleanup` flag to true. The cleanup writes no epoch or group revision and preserves the current grant and remaining amount, if present. A repeated reference after removal gives `UNKNOWN_GRANT`.

Natural expiry leaves the record stored. Its owner can revoke the retained expired record, and a successful same-group replacement ends the old instance. Revocation requires neither a positive balance nor a mature grant. If a reorganization removes a prior owner-wide revocation, replay can turn an old-epoch cleanup back into a current-epoch revocation.

### Owner-wide revocation

After the structural and input checks, change the owner's epoch to `newE` (4.1), including for an owner with no grants. The two-byte body carries no grant IDs, group list or expected values. There is no allowance, balance or existing grant prerequisite. Older epochs immediately lose spending authority and pending grants bound to the old epoch fail their context checks. The only state write is that owner's epoch. Stored grants and group revisions are not traversed or deleted.

An older signed owner-wide revocation can still stop the authority in effect when it confirms if its Bitcoin inputs remain available. It cannot add authority. Bitcoin rules prohibit a second spend of the same input on the same canonical chain.

### Delegated payment

Use the selected input as the signing Agent. After structure and step 1.1 pass, evaluate in this order.

| Step | Check | First reason on failure |
| --- | --- | --- |
| 5.1 | Grant ID exists | `UNKNOWN_GRANT` |
| 5.2 | Signing account matches the recorded Agent | `NOT_GRANT_AGENT` |
| 5.3 | `grantE` equals the owner's complete 32-byte current epoch | `GRANT_EPOCH_MISMATCH` |
| 5.4 | `h >= H + 1` | `GRANT_NOT_ACTIVE` |
| 5.5 | `h <= expiry` | `GRANT_EXPIRED` |
| 5.6 | For each allocation, first check positive amount, then actual output and its script, then add the amount to the precise total | `ZERO_AMOUNT`, `INVALID_RECEIVER_OUTPUT` for a missing or OP_RETURN output, `UNSUPPORTED_SCRIPT` for another unsupported script, or `U128_OVERFLOW` as soon as the accumulation exceeds the maximum |
| 5.7 | Gross total is within remaining allowance | `ALLOWANCE_EXCEEDED` |
| 5.8 | Gross total is covered by the owner's pre-state balance | `INSUFFICIENT_BALANCE` |

Use the exact grant instance and compare its full epoch to the owner's current epoch. Compare against the owner's pre-state balance before crediting the new allocations. On success, apply the owner debit, recipient credits and allowance consumption together. The state applies net changes per account, combining identical output indexes and recipients as needed, while retaining the original allocation detail. Allocation to the owner reduces the allowance by its gross amount even when the owner's net balance change is smaller. A grant capped at the maximum `u128` still has a finite allowance. Payments consume its remaining allowance like any other grant, while the stored cap continues to record the original grant amount. On exhaustion, immediately remove the grant and retain the group revision. Payments do not write an epoch or revision.

A zero balance alone never removes a grant. After receipt of more units, an existing grant with the correct instance, full epoch, usable heights and remaining amount can spend again. Receipts do not restore an expired, revoked, exhausted, replaced or old-epoch grant. Already confirmed spending may reduce remaining allowance without changing `E` or `G`, so it invalidates a replacement signed for a different remaining amount.

## Ordering and reorganization

Apply each transaction to its actual canonical pre-state in original block `txIndex` order. Revocation, owner-wide revocation, grants and spending all use this ordering. A payment applied before a revocation in the same block remains applied. Fees, mempool arrival and client actions do not change ordering. Each transaction-level `NO_OP` leaves the state intact and permits later healthy transactions in the block. Bitcoin already consumed the transaction inputs and fees under its own rules. The first possible payment may share block `H + 1` with a revocation. There is no full block in which revocation is guaranteed to happen first.

On a chain change, roll back the orphaned state, including grants, their remaining amounts, group revisions, owner epochs, balances and the current results. Then replay the winning branch under its own canonical heights and transaction order. Restore spending authority if the winning state allows it. A retained archived result has its original branch coordinates. A previous result has no authority to supply current state. An early payment confirmed in `H` fails and consumes its Bitcoin inputs and fee, so spending later needs available inputs. At the earliest spending position `H + 1`, a two-block reorganization can also replace `H`. In general, removing the old grant block when the old tip is at or after `H` requires rolling back `old tip − H + 1` blocks. Replacing only the payment block can still change its result through ordering, balance or the expiry boundary.

The same signed payment can apply at most once on a canonical branch. At most one of two transactions spending the same Bitcoin input can be included on that branch. Payments re-signed with independent inputs can both apply if the rules still allow them. When reconciling a fork, observe the actual result of each transaction at its own position. Bitcoin replacement policy, transaction version and fee effects can influence inclusion, without changing AIBRC validation. Every delegated payment, including a Bitcoin replacement transaction, uses the exact grant ID written in its body. The protocol performs no automatic reassignment within the grant group.

## Canonical state and snapshots

Serialize `assets`, `names`, `locators` and `balances` in that order, using the [version 1 canonical encoding](../spec/AIBRC_PROTOCOL_V0.25.md). Append each nonempty extension in the order `grants`, `grantGroups`, `ownerEpochs`. Omit an empty extension field.

| Field | Row | Sort order |
| --- | --- | --- |
| `grants` | `[id,owner,agent,asset,cap,remaining,H,expiry,grantE]` | Ascending full ID bytes |
| `grantGroups` | `[owner,agent,asset,G]` | Ascending tuple of owner, Agent and asset bytes |
| `ownerEpochs` | `[owner,E]` | Ascending owner bytes |

Write each 32-byte ID or marker as fixed-width lowercase hex in original byte order. Write `cap` and `remaining` as decimal strings without leading zeroes. Write `H` and `expiry` as unsigned 32-bit JSON integers. Each group has at most one stored grant, with a positive remainder no greater than its cap and a matching group row. Encode stored expired and old-epoch rows. Row presence reflects successful writes on the canonical branch, including if a stored marker has an all-zero representation. Removing a grant preserves its group revision, and the owner epoch is its own entry.

Serialize the whole object using compact version 1 JSON ordering and `JSON.stringify` string escaping. The canonical data is its UTF-8 bytes with no BOM, added whitespace or final newline. The state hash is SHA-256 of those complete bytes. Without extensions, the output is byte-for-byte version 1. Positions, lookup indexes and transaction result fields are outside this state fingerprint.

For a snapshot, first verify its provenance and byte hash for the same network, rules and verified block coordinate. Decode strictly and re-encode byte for byte. Reject a noncanonical key or row order, duplicate keys or groups, wrong types, sizes or letter case, explicitly empty extensions and nonminimal decimal representation. Verify that each referenced asset exists and that each grant has its group row, `0 < remaining <= cap <= u128max`, `H` and `expiry` in `u32`, and `expiry >= H + 1` under wide arithmetic. Apply these checks to expired and old-epoch rows as well. A rejected snapshot leaves the last verified head intact. Valid structure and a matching byte hash alone do not establish canonical-chain provenance. Replay from genesis under the same rules is the independent verification path.

## Transaction results

For a marked transaction actually interpreted as version 2, retain the original transaction, canonical position, `APPLIED` or `NO_OP`, and the first reason. Successful grants, revocations and cleanup are `APPLIED` with reason `VALID` and no payment allocations. Removing a grant does not remove its history. A query by full grant ID can include failed references to that ID. Its auxiliary location index does not enter the state hash. Current authority and remaining allowance come from canonical state.

### Result fields

Write all six keys only when the network has reached `K`, exactly one marker is extracted normally, the header, actual payload size and network checks at 0.2 pass, and the interpreter has selected wire version 2. Otherwise keep the original `{status, reason, assetId?}` result shape, with `assetId` governed by version 1 rules. Version 1 `APPLIED` Deploy and Transfer results include `assetId`. The early `NO_OP` cases in the table carry only `status` and `reason`. A block held at `NEEDS_UPGRADE` has no fabricated transaction result. Activated version 2 with an unknown opcode has the six-key format.

For a recognized operation, an original reference is available only when the actual pushed body has its full fixed prefix. The prefixes are 34 bytes for `delegate` (input and asset ID), 34 for `revoke` (input and grant ID), 2 for `revoke_all`, and 35 for `transfer_for` (input, count and grant ID). Preserve these references even when a later field fails or the declared length differs, using the actual body's bytes. Do not combine partial references or run additional validation beyond the failure point to fill the result. `signingAccount` is available only after all structure checks and step 1.1 pass. For `revoke` and `transfer_for`, the owner and asset from state become available only after the grant row has been found in the authoritative pre-state and the role check matches.

In the table, `I` is the complete referenced ID, `J` the ID newly derived by an applied grant, and `X` the complete asset ID from the `delegate` body or the role-matched stored grant. `A` is the owner, `B` the matched Agent, `S` the verified signer, and `C` a verified signer that fails the role check. A `null` value is distinct from an absent field. `cleanup` is always Boolean when the six fields are present. `debitedAccount` identifies the economic owner in a payment and the managed owner in a management result, which has no debit allocation.

| Operation and first failure or success | grantId | debitedAccount | signingAccount | assetId | operation | cleanup |
| --- | --- | --- | --- | --- | --- | --- |
| Outside the activated V2 result format, `NO_OP` for duplicate markers, V2 before `K`, wrong network, payload over 480 B or extraction failure | absent | absent | absent | absent | absent | absent |
| Version 1 `APPLIED` Deploy or Transfer, original result shape | absent | absent | absent | present under version 1 rules | absent | absent |
| V2, unknown opcode at 0.3 | null | null | null | null | null | false |
| Delegate, failure at 0.3, incomplete actual fixed prefix | null | null | null | null | delegate | false |
| Delegate, failure at 0.3 or 0.4, complete actual fixed prefix | null | null | null | X | delegate | false |
| Delegate, failure at 1.1 | null | null | null | X | delegate | false |
| Delegate, failure at 1.2 or 2.1–2.7 | null | A | A | X | delegate | false |
| Delegate, applied | J | A | A | X | delegate | false |
| Revoke, failure at 0.3, incomplete actual fixed prefix | null | null | null | null | revoke | false |
| Revoke, failure at 0.3 or 0.4, complete actual fixed prefix | I | null | null | null | revoke | false |
| Revoke, failure at 1.1 | I | null | null | null | revoke | false |
| Revoke, failure at 1.2 or no row at 3.1 | I | null | S | null | revoke | false |
| Revoke, wrong owner at 3.2 | I | null | C | null | revoke | false |
| Revoke, current epoch, applied at 3.3 | I | A | A | X | revoke | false |
| Revoke, old-epoch cleanup, applied at 3.3 | I | A | A | X | revoke | true |
| Owner-wide revocation, failure at 0.3 or 0.4 | null | null | null | null | revoke_all | false |
| Owner-wide revocation, failure at 1.1 | null | null | null | null | revoke_all | false |
| Owner-wide revocation, different input script at 1.2 | null | A | A | null | revoke_all | false |
| Owner-wide revocation, applied | null | A | A | null | revoke_all | false |
| Delegated payment, failure at 0.3, incomplete actual fixed prefix | null | null | null | null | transfer_for | false |
| Delegated payment, failure at 0.3 or 0.4, complete actual fixed prefix | I | null | null | null | transfer_for | false |
| Delegated payment, failure at 1.1 | I | null | null | null | transfer_for | false |
| Delegated payment, no row at 5.1 | I | null | S | null | transfer_for | false |
| Delegated payment, wrong Agent at 5.2 | I | null | C | null | transfer_for | false |
| Delegated payment, failure at 5.3 | I | A | B | X | transfer_for | false |
| Delegated payment, failure at 5.4–5.8 | I | A | B | X | transfer_for | false |
| Delegated payment, applied, including exhaustion | I | A | B | X | transfer_for | false |

For example, M02 omits every key. M05 and M06 both include all six keys. M05's shorter actual prefix leaves the grant ID null, while M06's complete prefix preserves `I` even though the count is zero. M23 retains signer `C` without filling owner and asset from the mismatched row. M24 retains owner `A`, Agent `B` and asset `X` because the role check has passed before the epoch mismatch. Projection never changes the first reason or spending rules.

## Worked examples

### Context commitment and replacement

All byte ranges below are inclusive consecutive byte values. `N=03`, owner `40…5f`, Agent `60…7f`, asset `80…9f`. Use the following full epoch and group revision.

```text
E = 78c671dd63606a76c1c128ffd01120c19dfe7d7483784c2a166e9fc4e4a2bde4
G = 4222914a364401b0cc2ba75580e16bb411fa1dd9d58ca0f45ae19edcbb6c4cab
```

For a remaining amount of 100, append `00000000000000000000000000000064`. The full tagged digest is `e8d477c0b964793b5d446d733cb6334b405b3a1b5e4602f03b486aef12cd9422`.

| Pre-state | 11 wire bytes in hex |
| --- | --- |
| Above E/G, 100 remaining | `e8d477c0b964793b5d446d` |
| Same E/G, 40 remaining after paying 60 | `4b6bd55683b05c9a714828` |
| Same E/G, no current-epoch row | `310e1eebb8e2b3131f0f40` |
| Initial E/G, each 32 zero bytes, no row | `cc2063f3f3d76ad6340e52` |

If A signs to replace a remainder of 100 with a new cap of 20 and B spends 60 first, the 40 remainder makes the signed context fail with `GRANT_CONTEXT_MISMATCH`. Exhausting the old grant before the replacement uses zero for the commitment. If this also empties A's balance, the earlier check gives `ZERO_OWNER_BALANCE`. Repeated spending can invalidate successive replacements bound to a stale remainder. Individual and owner-wide revocation do not depend on the remaining amount.

For a successful replacement, A starts with 200 and C with 0. B pays 60 to C from a 100 grant, leaving 40. A binds that 40 and confirms a replacement cap of 80 in H. The old instance ends. The new `(cap, remaining)` is `(80, 80)` while A and C stay at 140 and 60. In H+1 within expiry, a 50 payment to C under the new ID is `APPLIED`. The new grant becomes `(80, 30)` with A=90 and C=110. Total spending across both grants can reach `60 + 80 = 140`. A new cap of 20 instead would bound that cumulative total to 80.

### Canonical serialization examples

In a synthetic regtest example, an owner with no grants applies one owner-wide revocation. Use `N=03`, confirmed txid bytes `00…1f`, block hash bytes `20…3f` and owner bytes `40…5f`, all in display order. The JSON bytes from the first opening brace to the last closing brace are exactly 204 bytes.

```json
{"assets":[],"names":[],"locators":[],"balances":[],"ownerEpochs":[["404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f","78c671dd63606a76c1c128ffd01120c19dfe7d7483784c2a166e9fc4e4a2bde4"]]}
```

The complete bytes, from `7b` through `7d`, are shown as hex below.

```text
7b22617373657473223a5b5d2c226e616d6573223a5b5d2c226c6f6361746f7273223a5b5d2c2262616c616e636573223a5b5d2c226f776e657245706f636873223a5b5b2234303431343234333434343534363437343834393461346234633464346534663530353135323533353435353536353735383539356135623563356435653566222c2237386336373164643633363036613736633163313238666664303131323063313964666537643734383337383463326131363665396663346534613262646534225d5d7d
```

The SHA-256 is `32de2e697d4aed0367f1a35606b522f3d2197011a9496305907459d9b269b87b`. Adding a final LF produces 205 bytes with SHA-256 `dd0abf52217b2daa2b82ad82e8038d346c9c8379ec97f170adb02578f4692cbd`.

The following all-extension format example is 899 bytes. Its SHA-256 is `59710aec586dc6ee73f2560e21161a87d034564e801dd7c5f5e4da783af53048`. Its asset table lacks the grant's referenced asset, so it is a format-only example and fails snapshot state validation.

```json
{"assets":[],"names":[],"locators":[],"balances":[],"grants":[["7b608b3207cce4e62b4a978a16ad9989d76521700c5558f776d6e3353e56a03c","404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f","606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f","808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f","340282366920938463463374607431768211455","1",100,4294967295,"78c671dd63606a76c1c128ffd01120c19dfe7d7483784c2a166e9fc4e4a2bde4"]],"grantGroups":[["404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f","606162636465666768696a6b6c6d6e6f707172737475767778797a7b7c7d7e7f","808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f","f5bc33dfa5f96065d1f1a4c55d692d62015bd91fb0c834ef97104d96a287bde4"]],"ownerEpochs":[["404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f","78c671dd63606a76c1c128ffd01120c19dfe7d7483784c2a166e9fc4e4a2bde4"]]}
```

### First-failure examples

In each row, earlier checks pass unless identified. An amount of zero is in shortest form. In examples with extra body bytes, the declared length matches the actual body unless the row says otherwise. A healthy following transaction continues under the normal rules.

| Case | Inputs at the decision point | First reason |
| --- | --- | --- |
| M01 | Two recognized markers, one with a malformed push or unknown version | `DUPLICATE_STATE_INSTRUCTION` |
| M02 | Before K, valid V2 envelope and network, with a bad declared body length | `UNKNOWN_VERSION` |
| M03 | Activated V2 with both an unknown opcode and a bad declared length | `UNKNOWN_OPCODE` |
| M04 | Known opcode, bad declared length, nonminimal first item integer | `LENGTH_MISMATCH` |
| M05 | Incomplete payment prefix, with the zero count byte already available | `TRUNCATED_PAYLOAD` |
| M06 | Complete payment prefix, count 0, input index out of range | `EMPTY_ALLOCATIONS` |
| M07 | Complete payment prefix, count 26, input index out of range | `TOO_MANY_ALLOCATIONS` |
| M08 | First receiver index 1 encoded as `81 00`, followed by one extra body byte | `NON_CANONICAL_INTEGER` |
| M09 | Shortest receiver index exceeds 65535, with extra bytes | `RECEIVER_OUTPUT_INDEX_OUT_OF_RANGE` |
| M10 | Shortest amount exceeds u128, with extra bytes | `U128_OVERFLOW` |
| M11 | Valid body, owner input index outside the input list, zero cap | `INVALID_AUTH_INPUT` |
| M12 | Selected native P2TR key-path input signs SINGLE, with a zero cap | `UNSUPPORTED_SIGHASH` |
| M13 | Unknown asset and missing Agent output | `UNKNOWN_ASSET` |
| M14 | Known asset, missing Agent output, zero cap | `INVALID_AGENT_OUTPUT` |
| M15 | Agent output is OP_RETURN, with zero cap | `INVALID_AGENT_OUTPUT` |
| M16 | Agent output exists with an unsupported non-OP_RETURN script, with zero cap | `UNSUPPORTED_SCRIPT` |
| M17 | Supported Agent output derives the owner's account, with zero cap, zero balance or wrong commitment | `SELF_GRANT` |
| M18 | Correct identities, zero cap, stale context | `ZERO_AMOUNT` |
| M19 | Positive cap, zero owner balance, wrong context | `ZERO_OWNER_BALANCE` |
| M20 | Only E, only G, only remaining, or multiple context components are stale | `GRANT_CONTEXT_MISMATCH` |
| M21 | Revoke an old-epoch row by a different signer | `NOT_GRANT_OWNER` |
| M22 | Missing grant row and a signer other than that grant's former Agent | `UNKNOWN_GRANT` |
| M23 | Old-epoch grant exists, signer is a different account from its Agent | `NOT_GRANT_AGENT` |
| M24 | H=100, expiry=101, same block first grants, then revokes all, then pays | `GRANT_EPOCH_MISMATCH` |
| M25 | H=100, expiry=101, payment later in H with correct epoch and signer, one allocation is zero | `GRANT_NOT_ACTIVE` |
| M26 | H=100, expiry=101, h=102, one allocation is zero | `GRANT_EXPIRED` |
| M27 | A zero allocation names an absent output | `ZERO_AMOUNT` |
| M28 | First allocation is positive with an unsupported present non-OP_RETURN output, second allocation is zero | `UNSUPPORTED_SCRIPT` |
| M29 | Valid outputs for amounts max u128 and 1, third output missing, allowance and balance insufficient | `U128_OVERFLOW` |
| M30 | Valid allocations with a representable sum above both allowance and balance | `ALLOWANCE_EXCEEDED` |
| M31 | Valid allocations within allowance and above the owner's balance | `INSUFFICIENT_BALANCE` |
| M32 | Positive allocation to OP_RETURN, followed by a zero allocation | `INVALID_RECEIVER_OUTPUT` |
| M33 | Single well-formed push and full header, foreign network and unknown version | `UNKNOWN_NETWORK` |
| M34 | Single well-formed push, valid magic, total payload 481 bytes, unknown version or opcode | `PAYLOAD_TOO_LARGE` |
| M35 | Single recognized marker, nonminimal push with trailing script operations | `NON_MINIMAL_PUSH` |
| M36 | An extra expected value after a complete revoke or revoke_all body, with invalid input index | `LENGTH_MISMATCH` |
| M37 | Correct payment body and missing selected input, with no referenced grant | `INVALID_AUTH_INPUT` |
| M38 | Revoke selects a P2TR key-path SINGLE input and lacks the grant row | `UNSUPPORTED_SIGHASH` |
| M39 | Revoke_all has a complete 2-byte body (11-byte payload) and selects a P2TR key-path SINGLE input | `UNSUPPORTED_SIGHASH` |
| M40 | Agent output index encodes 65536 in shortest form, followed by extra bytes | `RECEIVER_OUTPUT_INDEX_OUT_OF_RANGE` |
| M41 | Allowance 1 and sufficient balance. First amount 2 uses a valid output and second amount 1 names an absent output | `INVALID_RECEIVER_OUTPUT` |
| M42 | For each management operation, A's selected input qualifies but another valid fee input uses C's script. The grant may also name an unknown asset and the revocation may name an absent ID | `MANAGEMENT_INPUT_SCRIPT_MISMATCH` |
| M43 | New or replacement grant at H=100 with expiry=100 and a stale context, other checks passing | `GRANT_EXPIRY_TOO_EARLY` |
| M44 | New cap binds remainder 100, B first spends 60, owner still has balance, E/G and expiry checks are otherwise valid | `GRANT_CONTEXT_MISMATCH` |

M42's management controls use different outpoints with the same owner script and apply when the other checks pass. A delegated payment can apply with a third party's fee input. M43 retains the old grant on failure and its expiry=101 control is usable in block 101 only. M44 preserves the post-payment remainder of 40 and the old grant. Binding 40 and passing the other checks can then produce a successful replacement. An eligible stored grant cannot be both immature and already expired under the stated height bounds.

### Block-order and fork examples

Each example starts independently with sufficient balance and nonconflicting Bitcoin inputs unless specified. Other signature, expiry and cap conditions pass.

| Case | Canonical order | Expected results |
| --- | --- | --- |
| B01 | Grant and then payment with the new ID in H | Grant `APPLIED`, followed by `GRANT_NOT_ACTIVE`. In reverse order with no pre-existing ID, the payment gives `UNKNOWN_GRANT` |
| B02 | K=H=100, A starts at 500, cap 100, expiry 120. At 101, B pays 60 to C, which starts at 0 | `APPLIED`, A=440, C=60, remaining 40. The same instruction before K is an unknown version. A three-block maturity rule would produce a different result at 101 and requires a different rule identity |
| B03 | At H, a mature old ID spends 30 from 100. Replacement binds 70. A further payment of 5 names the old ID | `APPLIED`, `APPLIED`, `UNKNOWN_GRANT`. With a replacement still bound to 100, the sequence is `APPLIED`, `GRANT_CONTEXT_MISMATCH`, `APPLIED`, leaving 65 |
| B04 | Replace at H, pay with the new ID later in H, then attempt another payment with that ID at H+1 | `APPLIED`, `GRANT_NOT_ACTIVE`, `APPLIED` |
| B05 | Old branch grants at 100 and pays at 101, then both blocks are replaced. Both original transactions are included in replacement block 101 with grant first | Grant `APPLIED` with the same ID and newly determined H and G, then `GRANT_NOT_ACTIVE`. A payment in replacement block 102 with available inputs can apply. With payment in replacement block 100 and grant only in replacement block 101, payment gives `UNKNOWN_GRANT`. Compare each block to direct replay of the winning chain |

For a mature grant, payment followed by an individual or owner-wide revocation stays applied. The reverse order gives `UNKNOWN_GRANT` after individual revocation and `GRANT_EPOCH_MISMATCH` after owner-wide revocation. A replay compares the entire canonical state and the original per-transaction outcomes.

## Reference and vectors

The [offline reference oracle](../reference/agent-key/README.md) and
[conformance vectors](../vectors/agent-key/README.md) provide deterministic
checks of the wire format, state transitions, result projection and replay.
The version 1 rules and vectors are available alongside them in
[the protocol specification](../spec/AIBRC_PROTOCOL_V0.25.md) and
[the vector directory](../vectors/README.md).

# AIP-0009 — Delivery outputs

**Live on mainnet.** AIP-0009 defines wire version 3. See the [activation context](../README.md#activation-context) for the first applicable block.

## 1. Purpose

A holder can assign a quantity of an AIBRC asset to a specific Bitcoin output. Only a transaction spending that output can move those units. The holder can continue using the rest of the account independently.

Suppose two outputs hold 40 and 60 units. An ordinary transfer spends only the second output and sends 45 units to another address. The remaining 15 become available in the original owner’s ordinary balance. The first output still holds 40. An existing authorization can use the available 15 under its own terms.

## 2. Activation and classification

Let `K9` be this network's activation height for wire version `03`. Let `K1` select AIP-0001, wire version `02`. Evaluate each independently at the transaction's actual height on the canonical chain, including the activation block. Either rule can activate first. They can also activate together. Apply only the rules explicitly active for the network and block being verified. A reader missing required schedule or chain evidence must retain the last verified state.

Use the V0.25 marker extractor and error precedence. A normally extracted single marker must pass the magic, minimum header, 480-byte payload limit, network and version checks. Before K9 a version 3 marker that reaches the version check gives `NO_OP / UNKNOWN_VERSION`. It cannot create a delivery. Never reinterpret old blocks because the tip passed K9. After K9, an unknown opcode gives `NO_OP / UNKNOWN_OPCODE`. An unassigned version gives `NO_OP / UNKNOWN_VERSION`. Section 5 still settles spent outputs. An activated rule that the reader cannot implement requires `NEEDS_UPGRADE` and discarding the whole candidate block, including prior transactions and refunds. Check rule support even on an empty block.

A network release identifies the network, base manifest digest, K1, K9 and two rule digests. The mainnet [activation record](../README.md#activation-context) gives the first applicable heights as `k1` and `k9`, respectively. Pin that record and the matching implementation before replay. A block height inferred from a transaction is insufficient evidence of a network rule. Synthetic heights in this directory are test data.

## 3. State and ownership

In addition to ordinary balances `B`, maintain a partial map `D` keyed by the Bitcoin outpoint `(txid, vout)`. Each row contains exactly one full asset ID, one owner account key and a positive unsigned 128-bit quantity. The key uses the transaction ID in display order. Derive the owner from the actual output scriptPubKey using the V0.25 account rule. Only the supported P2TR and P2WPKH shapes qualify. Wallets must check the destination because a supported script shape alone cannot prove that a recipient controls it.

A row can be created only on an output of the transaction currently being applied. Never add to an existing outpoint. Only the Bitcoin transaction consuming that outpoint can retire the row. There is no account-wide lock. Ordinary balances plus all live D quantities must equal the supply of each asset. Locked units are a subset of ordinary balances. An allowance reserves no units. Use exact integers, check overflow, and omit zero rows.

## 4. Encoding

Use a single ordinary AIBRC data push in OP_RETURN. All multibyte integers in this version are unsigned, fixed-width and big-endian. Indices are zero-based. The nine-byte header is `AIBR[4] | version:u8 | network:u8 | opcode:u8 | bodyLength:u16`. The magic bytes are `41494252`. Network codes are 00 mainnet, 01 testnet, 02 signet and 03 regtest. The length covers the entire remaining body, with no padding or trailing bytes.

| Opcode | Body in byte order | Payload including header |
| --- | --- | ---: |
| `07 CREATE` | `authVin:u16, assetId:32 bytes, vout:u16, amount:u128` | 61 bytes |
| `08 MOVE` | `assetId:32 bytes, n:u8, leg[, leg]` | 61 or 80 bytes |
| One leg | `kind:u8, vout:u16, amount:u128` | 19 bytes per leg |

The asset ID is the full 32-byte identifier. A name or short locator cannot substitute for it. Derive the number of legs from the exact body length. Kind 0 credits the ordinary balance of the indicated output's account. Kind 1 creates a delivery on that output. Opcode 09 has no defined behavior in this version and follows the unknown-opcode rule.

## 5. Transition for one transaction

Process verified Bitcoin blocks by height and transactions by their original position. Preserve input order. Before any mutation, resolve **every** input against the current D, including fee inputs and transactions with no AIBRC marker. A verified coinbase input has no prior output. A verified absence leaves a hole at that input position. Missing input evidence, an inconsistent row, duplicate consumption or an unreadable state requires discarding the candidate block. Absence and uncertainty are distinct.

Select the delivery path only for one recognized marker with exactly one normal payload whose version byte is 03. This choice precedes body validation. A malformed v3 body does not cause an ordinary instruction to run.

### 5.1 Ordinary path

For every other transaction, retire each consumed D row and credit its quantity to **its original owner's ordinary balance**, grouped by asset and owner, **before** executing the ordinary instruction once. Ordinary authorization and available-balance checks now see those credits. A missing, ambiguous, malformed, inactive or rejected instruction leaves the credits intact. A request to upgrade or a failure of required evidence rolls back the block.

- A V0.25 Transfer can use the returned amount in the same transaction. An unsuccessful transfer leaves the full returned quantity in the owner's ordinary balance.
- An AIP-0001 grant can meet its positive-balance condition through the return. Its first possible payment is in the following block. A valid older grant can use available funds at its own transaction position. The authorized agent receives no permission to spend the owner's Bitcoin inputs.
- Each input returns to its own owner. A third party's fee input does not contribute spendable units to the signer unless the account keys match.
- A future lock or conditional transfer must use the ordinary spendable balance under its own activated rules. This proposal activates neither.

A return to the original owner alone creates no Transfer or application deposit. A deposit processor must independently match an applied allocation and its payer.

### 5.2 CREATE

Validate the full asset ID, the designated input and its authorization under V0.25. Require a verified previous output and an eligible whole-transaction authorization. The accepted modes are DEFAULT or ALL for P2TR and ALL for P2WPKH. The selected output must exist and have a supported script. Validate a positive quantity and sufficient ordinary spendable balance **before any return of incidentally spent D**.

On success, debit that ordinary quantity from the authorized account and create the row at the selected output. On failure, create no row and make no ordinary debit. In either case return all consumed D to their original owners. A CREATE with zero ordinary balance cannot fund itself by spending an old delivery.

### 5.3 MOVE

1. Require a known asset and `1 ≤ n ≤ min(16, input count)`. Use exactly the first n positions. Collect the actual D rows there without closing gaps with later inputs. An empty group gives `MISSING_DELIVERY`. Check the asset of all present rows, then require a single common owner. A mismatch gives `WRONG_ASSET` or `MIXED_OWNERS`.
2. Validate **every** declared leg in wire order before allocation. Require kind 0 or 1, an existing supported destination, a distinct output index, a positive amount and a cumulative declared amount at most `2^128 − 1`. This includes a suffix that will receive no units.
3. Sum the actual quantities of the designated rows. For each leg in byte order assign the smaller of the remaining quantity and the declared amount. Apply the indicated credit or new row only for a positive assignment. Stop when exhausted. Return any remainder to the ordinary balance of the common original owner.
4. Return every D outside the first n positions to its own owner. On any invalid instruction, apply no legs and return **all** consumed D individually. Remove every consumed row exactly once. Never create an empty delivery.

MOVE authority follows the validated Bitcoin spend. Do not make the allocation conditional on another interpretation of its witness. Before signing, a wallet should verify the inputs, amounts, destinations, fees and change, and identify which outputs each signature covers. Bitcoin validation does not establish the validity of a token instruction.

For two nominal inputs of 100 each, if only one survives, a first leg of 120 receives 100 and a second leg receives zero. Reversing the legs can change who receives the units. With 200 available and a single leg of 120 the remaining 80 return to the original owner's ordinary balance. Partial fulfillment is intentional.

### 5.4 Results and commit

An applied delivery reports `APPLIED / VALID` for its asset. Validate the opcode before body length, exact declared length before layout, then asset existence before authorization or group checks. Other failures include `LENGTH_MISMATCH`, `BAD_LAYOUT`, `UNKNOWN_ASSET`, `INVALID_AUTH`, `BAD_COUNT`, `BAD_KIND`, `BAD_OUTPUT`, `DUPLICATE_OUTPUT`, `ZERO_AMOUNT`, `U128_OVERFLOW` and `INSUFFICIENT_BALANCE`. An invalid instruction is a NO_OP for the instruction only. Persist its independent spend effects. Commit the resulting ordinary state, allowance changes and delivery edits together. The next transaction, even in the same block, reads that result.

## 6. Canonical bytes, snapshots and reorganization

Start with the canonical state bytes for the existing rules, including the applicable Agent Key extensions. If D is empty use those exact bytes. Otherwise replace the final `}` with `,"deliveries":[`, the comma-separated rows below and `]}`.

`[txid,vout,assetId,owner,quantity]`

Use compact UTF-8 JSON with no BOM, whitespace or trailing newline. The three 32-byte identifiers are lowercase 64-digit hex strings. The output index is a JSON integer and must fit u16 for rows created by this version. Quantity is a positive decimal string without leading zeros. Sort by display-order txid bytes ascending, then by numeric vout ascending. Hash the entire resulting byte stream once with SHA-256. Serialize only the fields listed above.

Bind snapshots to the same network, rules, exact tip and digest. Reject duplicates, unsorted rows, wrong ranges, unknown assets, inconsistent supply and rows inconsistent with the unspent Bitcoin output or its original creation. An old post-activation snapshot cannot establish coverage merely because it has no rows. Restore a verified pre-activation anchor or replay from the start when coverage is missing.

Record before-images for all affected state and indexes. Undo orphaned transactions in reverse order, including a creation and spend in the same block. Reapply the replacement branch in canonical order. Remove the extension on crossing back before activation. Never publish a partially recovered head.

## 7. Verification

Use the delivery reference files [`reference.py`](../reference/delivery-output/reference.py), [`vectors.json`](../reference/delivery-output/vectors.json) and [`check.py`](../reference/delivery-output/check.py) together. Run `python3 -B check.py` in their directory with Python 3.10 or later. The script uses synthetic aliases, network 3 and illustrative heights. Wire examples are payloads without the Bitcoin push wrapper. JSON quantities in the fixtures may exceed IEEE-754 precision. Read them as exact integers.

`apply_block` accepts verified Bitcoin facts, a normalized pre-state and ordered transactions. It returns a fresh state and ordered effects. `b` is the ordinary balance map, `d` the outpoint map and `l` any locked subset. Optional `g` models a single verified allowance for composition examples. Each delivery row in a vector contains the asset, the owner and the quantity, in that order.

The oracle covers delivery transitions and their interaction with ordinary operations. It assumes independent Bitcoin validation and the other predicates of V0.25 and AIP-0001. It takes chain data and verified authorization facts as inputs. A zero or missing transfer lookup on a legacy reader cannot prove the outcome of a CREATE. Verify the historical creation effect even after a later spend removes the live row.

An indexer needs an exact lookup for each spent point, writes for affected rows and preimages for rollback. Sorted iteration can stream the canonical bytes. Computing the full state hash remains linear in the number of live rows.

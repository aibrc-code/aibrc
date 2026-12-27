# AIP-0010 — Indexer Execution Layer (EVM)

**Stage: Proposed. No opcode, wire bytes or activation height assigned.**

An execution layer would let anyone publish a program in a Bitcoin transaction and call it from another. Every indexer runs the same bytecode in block order and derives the same asset state, so a new application rule can ship as a program instead of a new protocol instruction.

## Purpose

AIBRC records ordinary balances on script-derived accounts. This proposal would
add program accounts to the same asset ledger. The EVM would provide a
deterministic execution model. The AIBRC host would control account identity,
authorization, asset movement and commitment to state.

Proposals 0002 to 0008 each add one building block. With an execution layer, locks, schedules, conditional settlement and reward pools could be written as programs while the base protocol stays small.

A program could implement a schedule, a conditional payout or a reward pool.
Publishing a program would leave the rules of Deploy, Transfer, Agent Key,
delivery outputs and existing Smart Covenant templates unchanged.

Bitcoin validates and orders transactions. AIBRC indexers would execute the
programs. Programs have no native BTC balance or authority over Bitcoin inputs.

## Publication and calls

- A publication requires a designated authorization input and a commitment to
  the exact runtime code. All code must be reconstructible from Bitcoin data
  available at the publication's canonical position. A URL or a hash alone is
  insufficient. A later transaction cannot complete an earlier publication.
- The execution profile must define how to locate and order the code, verify
  its length and commitment, and bound retrieval and validation work. A
  complete record with a bad commitment fails publication. Inability to obtain
  required chain evidence stops verification of the block.
- The publishing authorization must bind the exact code commitment and
  execution profile. A call must bind the target, input, attachments and any
  expiry to the same authorization. Reject any ambiguous reference.
- Code is immutable. Only successful publication creates a program account.
  A later call can target it in the same block, in transaction order.
- A call identifies the authorization input, target program, input data,
  optional attached assets and an optional last valid height. The last height
  is inclusive. The state at the call's transaction position determines the
  result. Simulation reads a named checkpoint and grants no authority.
- A program runs only when called. A time condition permits action on a
  qualifying call. It schedules no automatic transaction or background work.

## Marker and authorization

Apply [marker discovery and classification](../spec/AIBRC_PROTOCOL_V0.25.md)
before execution. Publication and a top-level call each require exactly one
well-formed recognized marker. Count recognizable malformed markers when
checking for duplicates. A duplicate prevents both publication and execution.
Other Bitcoin outputs remain subject to the existing marker rules.

The current 480-byte limit covers the complete AIBRC payload including its
header. The 80-byte compatibility profile does not guarantee relay. A program
or call cannot bypass the limit by adding markers. The code carrier and any
external call data must be specified and independently bounded before use.

Derive the caller from the designated input's verified previous output using
`TaggedHash("AIBRC/account/v1", scriptPubKey)` over the exact script bytes.
Use the existing whole-transaction authorization rules for that input. A fee
input, a caller label in the data, a publisher identity or a program's own
claim confers no additional authority.

## Accounts and assets

A program account has a 32-byte key in a separate domain bound to the network
and publishing transaction. A program key and a script key must never resolve to the same
balance entry. The full account key and account kind control asset access.

A 20-byte EVM address is only a call reference. The profile must specify a
deterministic mapping, including reserved built-ins. Reject an ambiguous
mapping before use. An alias cannot replace an existing principal. Host
operations resolve the full key and kind for the immediate caller and the
current program. They never authorize a debit by a short address alone.

Existing Transfer credits supported Bitcoin output scripts. It cannot credit a
program account. The first profile admits assets through an explicit attachment
to a call. Validate an existing asset by its full identity, a positive
unsigned 128-bit amount and the caller's available ordinary balance. Apply
all active spend restrictions. Use the full AIBRC asset ID for ledger access.
Ignore contract-local token names and balances
when determining AIBRC ownership.

Stage the attached debit and credit together. A program may debit only its
own available AIBRC balance, including the staged credit. The host pays a
script account through a supported output of the calling transaction.
Resolve its exact script and validate each allocation. Reject negative,
zero or overflowing amounts and any insufficient debit. Check accumulated
credits and conserve every asset across all affected accounts. Program code
cannot mint, burn, rename an asset or directly write the host ledger.

## What a program can see

| EVM value | Proposed first-profile rule |
| --- | --- |
| `block.number` | Height of the Bitcoin block containing the call |
| `block.timestamp` | Timestamp in that block's verified header. It need not increase from one block to the next. Height conditions use block height. |
| `msg.sender` | Short reference to the immediate caller. A built-in exposes its full account identity. |
| `msg.value`, `<address>.balance` | Always zero. Reject attempts to transfer native value. |
| `block.chainid` | A fixed value for the AIBRC network, pinned by the profile |
| Work remaining | The deterministic budget remaining in the current execution |
| Transaction outputs | Ordered output scripts and satoshi amounts of the calling Bitcoin transaction, via the host |
| Other environmental values | Use only values explicitly defined by the pinned revision and profile. Unsupported reads fail deterministically. |

All execution inputs must be reproducible from the verified chain, the
applicable rules and the current state. No network service, local clock,
wall-time timeout, private input, model output or operator choice may decide
a result. A program cannot read the final state of its own block.

## Ordering and failure

Process canonical blocks by height and transactions in their original order.
First resolve all spent outputs under the applicable
[AIP-0009](AIP-0009-delivery-output.md) rules, including fee inputs. Publication
and calls use the ordinary path. Return consumed deliveries to each original
owner before evaluating the instruction. Only a return to the caller can
increase that caller's spendable balance.

Begin the execution journal after those returns. Reject an expired call, a
missing target proven absent, invalid authorization or insufficient funds
before running code. Revert, invalid execution, exhausted work, a forbidden
host operation or a failed asset check discards all changes made by the
call, including its attachment, storage writes, transfers and logs. Earlier
ordinary returns stand. A failed publication leaves no code or account.
The execution profile must fix error precedence and stable result codes.

On success commit all effects together before processing the next transaction.
Later transactions see the committed state. No interpreter failure, missing
evidence or local resource failure may be presented as a deterministic program
rejection. Discard the entire candidate block on such a fault, including
earlier transactions and ordinary returns in that block.

## Work and storage

Pin the EVM revision, enabled operations, host interfaces, environmental
values, work schedule and limits in the rule identity. Derive each transaction's
budget from its own verified Bitcoin transaction weight. No shared first-come
budget may cause later valid calls to fail.

Charge before doing work, including parsing, code reconstruction, memory
expansion, host reads, state access, writes, logs and returned data. Bound
code size, touched accounts, asset movements, storage keys, persistent
growth and receipt size independently. Failed calls still consume work.
Releasing storage or reverting does not restore the work budget. A local
deadline cannot change the result.

All indexers must charge the same work for the same operation regardless of
caching, database layout or hardware. The profile must demonstrate a worst-case block bound, including repeated
calls, state commitment, persistence and rollback. Per-call bounds alone do
not bound accumulated storage or the cost of hashing the entire ledger.

## State, receipts and recovery

The current state fingerprint is `SHA256(UTF8(canonical_json))` over the
complete canonical state. An incremental commitment for program storage
requires a separately specified version and equivalence tests before use.
The [Merkle reference](../merkle/STATE_PROOF_REFERENCE.md) does not replace
today's state hash.

The versioned commitment must cover program identity, code commitments,
storage, address mappings, program balances and every other value that can
affect future execution. Define canonical ordering and the treatment of
absent, deleted and zero-valued entries. A restored snapshot must verify its
chain position, rule identity, full state commitment and availability of the
exact code before serving results.

Each execution produces a receipt identifying its canonical position, program,
caller, outcome, work used, committed asset movements and logs. A failed call
has no committed movements or logs. Receipts are replay results. A receipt
cannot authorize a transfer. Any replay guard affecting a later call belongs
in committed state.

Undo orphaned transactions in reverse order, including publication followed by
a call in the same block. Remove orphaned receipts and restore code availability,
account mappings, balances, storage and ordinary delivery returns together.
Replay the replacement branch under the rules applicable at each position.

Apply the existing network and version checks in order. An inactive unknown
version yields the existing no-op result. An activated rule that the reader
cannot execute requires `NEEDS_UPGRADE`. The reader must discard the candidate
block, keep the previous verified block and withhold claims of current state.
A historical replay must never substitute the latest execution profile for
the one required by the block.

## Native BTC

A program may inspect an output's script, position and satoshi amount. These
facts alone do not identify the payer, establish a unique claim or authorize
a debit. An application using an output as a condition must bind the intended
recipient and terms and prevent duplicate credit for that output.

A confirmed Bitcoin payment stands even if execution fails. A reservation
cannot make Bitcoin reverse the payment. Spending a BTC output requires
satisfying its Bitcoin script independently of program state.

## First profile and other proposals

One script-account caller, one published target and at most one attached
asset per top-level call. An attachment is optional so a recipient can
claim an existing entitlement without transferring more units. The minimal
profile excludes program-to-program calls, delegated execution,
program creation from code, code replacement, self-destruction or outbound
BTC. A local read or simulation cannot commit writes, transfers or logs.

- [AIP-0001](AIP-0001-delegation-v1.md) authorizes bounded asset payments by
  a delegate. It does not give program code access to the owner's balance.
  Program allowances would require separate rules. An existing grant cannot
  authorize a call or spend a delivery output.
- [AIP-0002](AIP-0002-multiasset-transfer.md) supplies no implicit consent
  for additional assets or payers. [AIP-0003](AIP-0003-lock.md) restrictions,
  if active, must also apply to attachments and program debits. A program
  can restrict the release of its own funds. It cannot impose a protocol
  lock on a script account or trigger release in an empty block.
- A [binding](AIP-0004-bind.md) or [attestation](AIP-0005-attest.md) alone
  cannot authorize a payment. A [checkpoint](AIP-0006-checkpoint.md) used
  as evidence must identify a previously verified state and its rules.
- [AIP-0007](AIP-0007-conditional.md) conditions confer no extra signing
  authority. A reward program modeled on
  [AIP-0008](AIP-0008-verification-reward.md) must fund payouts from existing
  assets, commit the round and claim history, and prevent duplicate claims.
  A call-driven payout requires a transaction. It cannot implement automatic
  round-boundary settlement under this profile. Program examples do not
  activate any of these proposals.

## Open questions

The code carrier and data-availability proof, compiler and ABI compatibility,
the exact address mapping, host operation limits, storage lifetime, incremental
commitment and upgrade procedure remain open. A later profile could specify
nested calls with a shared work budget and explicit rollback boundaries.
Such calls must preserve each immediate caller's identity and isolate each
program's storage and spending authority.

Before adoption, independent implementations must agree on vectors covering
publication, execution, failure, asset conservation, collisions, resource
exhaustion, snapshot recovery and reorganization. Include a call that spends
a delivery and then reverts, and a confirmed BTC payment whose call fails.

Do not construct or sign transactions from this outline.

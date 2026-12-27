# 08 · Protocol evolution: from asset rules to open Agent economies

AIBRC begins with assets, script accounts and deterministic state. Its next chapters explore how the same
foundation can express limited authority, timed availability, identity relationships and settlement conditions.
The direction is composable: each new rule adds a building block that independent applications can use.

## Why R1 is the starting point

R1 is the first fixed Smart Covenant rule template. It turns selected fee and fee-routing policies
into public calculations that developers and Agents can run locally. Its immutable reference text also
names 15 extension directions, giving future rule design a shared vocabulary.

Future R2, R3 and later templates can introduce new rules under their own reference identities. Each
asset keeps the rule version selected at creation. The [15-direction map](04-smart-covenant.md#built-to-evolve-r1-r2-and-beyond)
connects these topics to application guides and proposals: from Agent authority and service payments to
community budgets, receipts and external relationships.

Rule-template versions identify application rules. AIPs develop shared protocol building blocks such as
delegation, locks and statements; adopted building blocks can support new application templates.

<a id="seven-proposals-one-shared-foundation"></a>

## Ten AIPs, one shared foundation

| Proposal | New building block | What builders could create |
| --- | --- | --- |
| [AIP-0001 · Agent Key](../proposals/AIP-0001-delegation-v1.md) | Asset-specific delegated authority, total allowances and height bounds | Bounded assistants and community operating roles |
| [AIP-0002 · Multi-asset transfer](../proposals/AIP-0002-multiasset-transfer.md) | Several assets allocated in a defined operation | Richer distributions and same-protocol asset interactions |
| [AIP-0003 · Lock](../proposals/AIP-0003-lock.md) | Height-based availability and explicit release rules | Vesting, reserved budgets and scheduled commitments |
| [AIP-0004 · Bind](../proposals/AIP-0004-bind.md) | Typed relationships between accounts and objects | Community identities, collections and service ownership relationships |
| [AIP-0005 · Attest](../proposals/AIP-0005-attest.md) | Attributable statements and receipts | Credentials, delivery records and portable work histories |
| [AIP-0006 · Checkpoint](../proposals/AIP-0006-checkpoint.md) | Statements identifying a block, rules and state commitment | Contextual indexer comparison and checkpoint exchange |
| [AIP-0007 · Conditional settlement](../proposals/AIP-0007-conditional.md) | Asset transitions gated by defined evidence | Evidence-linked payment and conditional exchange designs |
| [AIP-0008 · Verification reward](../proposals/AIP-0008-verification-reward.md) | Rule-defined payouts for recomputing a committed record set | Owner-funded pools that reward independent verification |
| [AIP-0009 · Delivery outputs](../proposals/AIP-0009-delivery-output.md) | CREATE and MOVE | AIBRC units assigned to specific Bitcoin outputs |
| [AIP-0010 · Indexer execution](../proposals/AIP-0010-indexer-execution.md) | Published programs that every indexer executes | Locks, schedules and reward pools written as programs |

Agent Key authorization (AIP-0001) and delivery outputs (AIP-0009) are active on Bitcoin mainnet. See the [mainnet activation record](../README.md#activation-context).

AIP-0002 through AIP-0008 and AIP-0010 remain **Proposed**.

## From an owner key to a useful mandate

Agent Key lets people authorize a task while keeping the owner key in their wallet. The protocol scopes
a grant by asset, total allowance and block heights. A controlled signing component and the protocol's
interpreter enforce the mandate, while the model handles planning and interaction.

That foundation can be combined with identity, receipts and separately specified settlement conditions.
A service Agent could purchase a dataset, leave a work receipt and operate from an explainable budget. The
[Smart Covenant chapter](04-smart-covenant.md) covers scope and revocation; the
[Agent guide](applications/04-delegated-agents.md) develops a concrete scenario.

```text
Read and understand
  → preview and prepare
  → obtain explicit authority
  → execute within the mandate
  → inspect the result and receipt
```

Applications can also offer read-only MCP interfaces. Market-data tools such as `list_markets`, `get_market`
and `get_recent_trades` are application examples that expose public data with source time and status.
They are not protocol requirements or dependencies of the [standalone indexer](run-indexer.md).
Protocol-level Agent Key authorizes bounded asset operations. Its
[scope and ERC-7715 design reference](04-smart-covenant.md#agent-key-give-an-agent-a-clear-mandate)
are explained in the Smart Covenant chapter.

## From a whole ledger to a local proof

The current canonical state hash is `SHA256(canonical_state_bytes)`. It gives independent implementations a
fingerprint of the complete state for the same network, block and rules. Canonical serialization currently
traverses that state and sorts its records.

The [Merkle reference](../merkle/STATE_PROOF_REFERENCE.md) proposes a different output: domain-separated sparse
trees for assets, names, locators and balances. A client accepting an appropriate state root could verify one
record with its authentication path rather than download the entire ledger.

```text
Canonical history + protocol rules
  ↓
Independent state calculation
  ├─ Current state hash → compare complete results
  └─ Proposed Merkle root → verify local records
```

This direction puts a useful check close to the Agent or wallet: obtain the account record and its path,
then verify it against an accepted state root. The current reference uses 256 uncompressed sibling hashes,
occupying 8,192 bytes before other fields. Compression and aggregation can develop a smaller proof format;
the [technical reference](../merkle/STATE_PROOF_REFERENCE.md) explains the root and chain context.

## Independent verification, close to the person using it

Open code and shared vectors let builders create genuinely independent implementations. Wallets, data
services and user-side Agents could compare a block identity and state commitment, then locate the first
place their results diverge.

```text
Bitcoin history + applicable rules
  ├─ Independent indexer A
  ├─ Independent indexer B
  └─ User-side verifier
       ↓
Compare the same block and state commitment
       ↓
Locate and recompute a disagreement
```

This is verification through reproducible calculation, without a new committee voting asset state into
existence. Checkpoints may accelerate startup under an explicit acceptance policy. Continued chain checking,
available history and implementation diversity keep that comparison meaningful.

Timestamp anchors have another role: showing that committed bytes existed before an anchoring boundary.
OTS can support that record, while deterministic replay establishes asset-state interpretation. These are
complementary evidence, with the full distinctions in the [trust model](../TRUST_MODEL.md).

## Privacy: disclose what a service actually needs

A public account ledger can still support research into better data minimization. A community application
might need an eligibility result rather than a person's complete account history. A lightweight wallet might
need a single state record rather than a full download.

[Selective disclosure](applications/14-private-proofs.md) explores those possibilities. Merkle membership,
private property proofs and confidential amounts solve different problems. The current core is public;
privacy features remain **Research**, with their proof assumptions, freshness and revocation to be specified.

## Resident Agents and Living Assets

A [Resident Agent](applications/06-resident-agent.md) explores persistent identity, a bounded treasury,
versioned memory and a service that earns its operating budget. A [Living Asset](applications/10-living-assets.md)
explores a related question: can ownership and a defined handover let a new operator continue that service?

Both keep inference and large content off-chain. Bitcoin anchors the economic history; proposed AIBRC rules
could identify authority and relationships. A complete service also needs available content, licensed tools,
operator rotation and a workable handover. These research directions give the Agent economy a concrete
shape: services that can cooperate, account for their costs and continue beyond one interface.

## Open evolution

A new capability starts with a useful question, then becomes a precise rule others can implement.

```text
Concrete use and proposed rule
  → specification and positive/negative vectors
  → implementation and independent review
  → activation context and verifier releases
  → shared interpretation under the new version
```

State changes must carry through encoding, validation, hashing, rollback, snapshots and every consumer.
The existing name-policy schedule is one defined activation rule; generic extension activation needs its own
complete design. `activatedVersions` supplies classification context, not network coordination.

Contribute an [AIP](../CONTRIBUTING.md), an independent implementation, test vectors or an application.
Code is [MIT](../LICENSE-CODE); documentation is [CC0-1.0](../LICENSE-DOCS).

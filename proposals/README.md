# AIBRC Improvement Proposals

Agent Key authorization (AIP-0001) and delivery outputs (AIP-0009) are active on Bitcoin mainnet. See the [mainnet activation record](../README.md#activation-context).

AIP-0002 through AIP-0008 and AIP-0010 remain **Proposed**.

| Proposal | Question it answers |
| --- | --- |
| [AIP-0001: Delegation v1](AIP-0001-delegation-v1.md) | Active on mainnet (v4.3). How can an owner grant limited asset-transfer authority to an Agent account? |
| [AIP-0002: Multi-asset transfer](AIP-0002-multiasset-transfer.md) | Can one instruction atomically allocate several AIBRC assets? |
| [AIP-0003: Lock](AIP-0003-lock.md) | Can specified assets be unavailable until a Bitcoin height? |
| [AIP-0004: Bind](AIP-0004-bind.md) | Can an authorized account publish an explicit typed association? |
| [AIP-0005: Attest](AIP-0005-attest.md) | Can an account commit to a receipt, credential or memory-root statement? |
| [AIP-0006: Checkpoint](AIP-0006-checkpoint.md) | Can indexers publish comparable state commitments? |
| [AIP-0007: Conditional](AIP-0007-conditional.md) | Can an asset movement require deterministic transaction conditions? |
| [AIP-0008: Verification reward](AIP-0008-verification-reward.md) | Can a rule-bound pool pay accounts that recompute a committed record set? |
| [AIP-0009: Delivery outputs](AIP-0009-delivery-output.md) | How do CREATE and MOVE assign AIBRC units to Bitcoin outputs? |
| [AIP-0010: Indexer execution layer (EVM)](AIP-0010-indexer-execution.md) | Can asset rules ship as programs that every indexer executes? |

A proposal progresses through explicit specification, independent positive and
negative vectors, review, complete state/recovery consumer integration, and an
activation announcement. A version set accepted by a pure parser is not a
complete height-activation system. Historical replay must retain earlier rules;
clearing an application's database does not reset Bitcoin history.

Do not construct or sign spendable transactions from these outline fields.
The current 480-byte payload ceiling and compatibility profile remain reference
constraints, not permission to sacrifice authorization identity to save bytes.
New rules need new public vectors and a reviewed activation design.

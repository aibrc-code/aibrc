# Protocol milestones

The [base release](../config/release.json) fixes the start of the ledger. The [mainnet activation record](../config/aibrc-activation.json) sets the first block for each later rule. Apply each rule from its recorded height, including that block.

| Bitcoin block | Date (UTC) | What changed | How to check |
| --- | --- | --- | --- |
| 976,720 | 2026-11-20 | AIBRC mainnet replay starts. Name Policy V2 applies from this block. | Check `genesisHeight` and `namePolicyVersion` in the [release file](../config/release.json). |
| 981,780 | 2026-12-27 | [Agent Key](../proposals/AIP-0001-delegation-v1.md) activates. An owner can authorize an Agent to transfer one AIBRC asset within a total allowance and a block range. | Check `k1` in the [activation record](../config/aibrc-activation.json). A new grant can first be used in the following block. |
| 981,780 | 2026-12-27 | [Delivery outputs](../proposals/AIP-0009-delivery-output.md) activate. CREATE assigns units to a specific Bitcoin output. MOVE allocates units when delivery outputs are spent. | Check `k9` in the same record. For a successful CREATE, compare the original output index with `deliveryVout`. |

## Verify a past allocation

1. Verify the SHA-256 of the complete activation file, including its final newline, against the [published digest](../README.md#activation-context). Use an indexer that supports the rules active at the transaction height.
2. Look up the transaction ID with [`get-transfer`](run-indexer.md). For a CREATE, check `status` is `APPLIED`, then compare the asset ID, receiver account, atomic amount and `deliveryVout` with the transaction. The record describes the original allocation even if the output has since been spent.
3. Query `state-at` for that block height. Match its block hash against the Bitcoin chain. Compare `stateHash` with an independent replay at that same block. Check both reads use the same verified tip and rule context. A missing record or incomplete coverage leaves the result unverified.

## Proposed rules

[AIP-0010](../proposals/AIP-0010-indexer-execution.md) proposes an EVM execution layer for indexers. It has no assigned activation height. See the [proposal directory](../proposals/README.md) for the status of each AIP.

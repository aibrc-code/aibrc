# Agent Key tools

[Read the guide and command examples](../../docs/agent-pay-and-verify.md). From a built repository run `node tools/agent-cli/cli.mjs --help`. Use `npm run test:agent-cli` for the disconnected fixtures.

- The status and verify commands accept public addresses, transaction IDs and service base URLs. HTTPS is required outside loopback. The indexer must use loopback.
- Exit 0 returns one JSON object. Failures exit nonzero with a short error code on stderr. A successful query may still report an unknown estimate, no indexer, an unresolved transaction or a protocol rejection.
- Each source read has a 12-second deadline. Each run allows at most 5,000 logical reads per source and 64 MB of raw transaction hex. The history cap is ten confirmed pages per address. A partial indexer list is never reported as complete.
- `verify` covers ordinary Transfer and the four Agent Key operations. `chain.recipients` lists the amounts requested. `chain.meetsStructuralChecks` only describes the visible structure. Use `settled` for the protocol result.
- The optional [signer](signer/README.md) creates a separate working key locally. It accepts structured payment requests over a Unix socket. A preview does not sign. Reconcile the stable request ID after submission. Explicit --rebroadcast can only relay the stored bytes. BTC returns require a separate owner unlock.
- Test transactions have no spendable inputs. The separate signer suite verifies real signatures over synthetic transactions without external broadcasting.

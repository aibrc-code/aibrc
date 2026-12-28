# Local signer

[Setup, policy, payment and recovery](../../../docs/agent-pay-and-verify.md#pay-from-an-agent-grant)

Install with `npm ci --prefix tools/agent-cli/signer --ignore-scripts`. This separate package uses the locked `@scure/btc-signer` library. No signer package is needed for read-only commands. The local database stores an encrypted working key and the durable payment journal. No private key or transaction hex is accepted on the socket. Reconciliation is read-only by default. Only an explicit retry may send the sealed transaction again. Use [owner-only BTC return](../../../docs/agent-pay-and-verify.md#return-btc-to-the-owner) to recover approved fee funds.

For offline tests, build from the repository root, install the signer and the existing test-only Bitcoin parser with `npm ci --prefix tools/sign --ignore-scripts`, then run `npm run test:agent-pay` inside a disconnected environment with a private temporary filesystem. Test fixtures generate ephemeral keys and communicate only with in-memory or loopback services. They do not prove mainnet acceptance.

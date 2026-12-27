import { classifyScriptPubKey, deriveAccountKey, type Allocation, type ProtocolState, type ReasonCode, type TxInputContext, type TxOutputContext } from "./index.js";

export function balanceKey(assetId: string, accountKey: string): string {
  return `${assetId}:${accountKey}`;
}

export function validateAuthorization(input: TxInputContext | undefined): ReasonCode {
  if (!input) return "INVALID_AUTH_INPUT";
  const scriptType = classifyScriptPubKey(input.prevoutScriptPubKeyHex);
  if (scriptType === "UNSUPPORTED") return "UNSUPPORTED_SCRIPT";
  if (scriptType === "P2TR" && (input.sighashType === 0x00 || input.sighashType === 0x01)) return "VALID";
  if (scriptType === "P2WPKH" && input.sighashType === 0x01) return "VALID";
  return "UNSUPPORTED_SIGHASH";
}

/** Commit one already validated transfer, including payments back to its owner. */
export function applyAllocationBalances(
  state: ProtocolState, assetId: string, senderAccount: string,
  allocations: readonly Allocation[], outputs: readonly TxOutputContext[],
): void {
  const senderKey = balanceKey(assetId, senderAccount);
  const total = allocations.reduce((sum, allocation) => sum + allocation.amount, 0n);
  const deltas = new Map<string, bigint>([[senderKey, -total]]);
  for (const allocation of allocations) {
    const account = deriveAccountKey(outputs[allocation.receiverOutputIndex]!.scriptPubKeyHex);
    const key = balanceKey(assetId, account);
    deltas.set(key, (deltas.get(key) ?? 0n) + allocation.amount);
  }
  for (const [key, delta] of deltas) {
    const next = (state.balances.get(key) ?? 0n) + delta;
    if (next === 0n) state.balances.delete(key);
    else state.balances.set(key, next);
  }
}

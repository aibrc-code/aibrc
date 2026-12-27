import { Buffer } from "buffer";
import type { ProtocolState } from "./index.js";

export function canonicalStateFields(state: ProtocolState) {
  const compareStrings = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
  const compareCanonicalNames = (left: string, right: string) => Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
  const compareLocators = ([left]: [string, string], [right]: [string, string]) => {
    const [leftHeight, leftIndex] = left.split(":").map(Number) as [number, number];
    const [rightHeight, rightIndex] = right.split(":").map(Number) as [number, number];
    return leftHeight - rightHeight || leftIndex - rightIndex;
  };
  return {
    assets: [...state.assetsById.values()]
      .sort((left, right) => compareStrings(left.assetId, right.assetId))
      .map((asset) => ({
        assetId: asset.assetId,
        name: asset.name,
        network: asset.network,
        totalSupply: asset.totalSupply.toString(),
        deployTxid: asset.deployTxid,
        ownerOutputIndex: asset.ownerOutputIndex,
        locator: [asset.locator.blockHeight, asset.locator.txIndex],
      })),
    names: [...state.assetIdByName.entries()].sort(([left], [right]) => compareCanonicalNames(left, right)),
    locators: [...state.assetIdByLocator.entries()].sort(compareLocators),
    balances: [...state.balances.entries()]
      .filter(([, balance]) => balance > 0n)
      .sort(([left], [right]) => compareStrings(left, right))
      .map(([key, balance]) => [key, balance.toString()]),
  };
}

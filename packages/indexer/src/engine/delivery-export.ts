import { createHash } from "node:crypto";
import {decodeAgentKeyState} from "./agent-key-snapshot.js";
import {serializeCanonicalState, type ProtocolState} from "@aibrc/protocol";
import {assertDeliveryRow, deliveryStateChunks,type Delivery} from "@aibrc/protocol";
import type { SerializedEngineSnapshot } from "./types.js";

/** Explicit export/import only: ordinary runtime checkpoints never embed a second D copy. */
export function splitDeliveryArchive(snapshot:SerializedEngineSnapshot,state:ProtocolState){
  if(!snapshot.deliveryScope)throw Error("DELIVERY_EXPORT_SCOPE_MISSING");
  const raw=Buffer.from(snapshot.protocolStateHex,"hex");
  if(createHash("sha256").update(raw).digest("hex")!==snapshot.stateHash)throw Error("DELIVERY_EXPORT_HASH");
  const {deliveries,...base}=JSON.parse(raw.toString("utf8"));
  const bytes=snapshot.agentKey?Buffer.from(JSON.stringify(base)):serializeCanonicalState(state);
  if(snapshot.agentKey)decodeAgentKeyState(bytes,createHash("sha256").update(bytes).digest("hex"),
    snapshot.agentKey,snapshot.canonicalTip!.height);
  return {bytes,rows:decodeRows(snapshot,state,bytes)};
}
export function readExportedDeliveries(snapshot:SerializedEngineSnapshot,state:ProtocolState):Delivery[]{
  return splitDeliveryArchive(snapshot,state).rows;
}
function decodeRows(snapshot:SerializedEngineSnapshot,state:ProtocolState,base:Buffer):Delivery[]{
  if(!snapshot.deliveryScope) throw Error("DELIVERY_EXPORT_SCOPE_MISSING");
  const raw=Buffer.from(snapshot.protocolStateHex,"hex");
  const parsed=JSON.parse(raw.toString("utf8")) as {deliveries?:unknown};
  const rows:Delivery[]=[];
  if(parsed.deliveries!==undefined){
    if(!Array.isArray(parsed.deliveries)||!parsed.deliveries.length)throw Error("DELIVERY_EXPORT_EMPTY");
    for (const v of parsed.deliveries) {
      if(!Array.isArray(v)||v.length!==5||typeof v[4]!=="string"||!/^[1-9][0-9]{0,38}$/.test(v[4]))
        throw Error("DELIVERY_EXPORT_SHAPE");
      const row={txidDisplayBytes:v[0],vout:v[1],assetId:v[2],owner:v[3],amount:BigInt(v[4])};
      assertDeliveryRow(row);
      if(state.assetsById.get(row.assetId)?.network!==snapshot.deliveryScope.network)
        throw Error("DELIVERY_EXPORT_ASSET");
      rows.push(row);
    }
  }
  let cursor=0;
  for(const chunk of deliveryStateChunks(base,rows)){
    if(!raw.subarray(cursor,cursor+chunk.length).equals(chunk))throw Error("DELIVERY_EXPORT_NON_CANONICAL");
    cursor+=chunk.length;
  }
  if(cursor!==raw.length||createHash("sha256").update(raw).digest("hex")!==snapshot.stateHash)
    throw Error("DELIVERY_EXPORT_HASH");
  return rows;
}

import type { ApplyResult, NetworkId, ProtocolState, TransactionContext } from "@aibrc/protocol";
import {
  DELIVERY_VERSION, assertDeliveryRow, deliveryKey, settleDeliveries,
  type Delivery, type DeliveryEffect, type DeliveryPoint,
} from "@aibrc/protocol";

/** get() must throw on an unavailable view. Undefined means a proven absence.
 * ordered() is a forward-only cursor over the same view, never an RPC per vin. */
export interface DeliveryReader {
  get(key:string):Delivery|undefined;
  ordered():Iterable<Delivery>;
}
export type DeliveryEdit = Readonly<{ before: Delivery|null; after: Delivery|null }>;
export type DeliveryActivity = Readonly<{ txid:string; txIndex:number; effect:DeliveryEffect;grantActive?:boolean }>;

function compare(a:Delivery,b:Delivery){
  return a.txidDisplayBytes < b.txidDisplayBytes ? -1 :
    a.txidDisplayBytes > b.txidDisplayBytes ? 1 : a.vout-b.vout;
}

function same(a:Delivery|null,b:Delivery|null):boolean {
  return a===b || (!!a && !!b && !compare(a,b) && a.assetId===b.assetId && a.owner===b.owner && a.amount===b.amount);
}

/** An overlay is discarded on a failed block. The base remains unchanged.
 * Only the block's touched rows are sorted, never the entire UTXO set. */
export class DeliveryBlock implements DeliveryReader {
  private readonly edits = new Map<string,DeliveryEdit>();
  private readonly events: DeliveryActivity[] = [];
  constructor(private readonly base:DeliveryReader) {}

  get(key:string) {
    const e=this.edits.get(key);
    return e ? e.after ?? undefined : this.base.get(key);
  }
  get changes():readonly DeliveryEdit[] { return [...this.edits.values()]; }
  get activities():readonly DeliveryActivity[] { return this.events; }

  *ordered():IterableIterator<Delivery> {
    const inserts=[...this.edits.values()].flatMap(e=>e.after?[e.after]:[]).sort(compare);
    let i=0;
    for(const row of this.base.ordered()) {
      while(i<inserts.length && compare(inserts[i]!,row)<0) yield inserts[i++]!;
      if(!this.edits.has(deliveryKey(row))) yield row;
    }
    while(i<inserts.length) yield inserts[i++]!;
  }

  private change(from:Delivery|null,to:Delivery|null) {
    if (!from && !to) throw new Error("DELIVERY_EMPTY_EDIT");
    if (from) assertDeliveryRow(from);
    if (to) assertDeliveryRow(to);
    const key=deliveryKey((from??to)!);
    if ((from && to && compare(from,to)) || !same(this.get(key)??null,from)) {
      throw new Error("DELIVERY_PREIMAGE_MISMATCH");
    }
    const prev=this.edits.get(key);
    const before=prev ? prev.before : from;
    if(same(before,to)) this.edits.delete(key); // includes create then consume in one block
    else this.edits.set(key,{before,after:to});
  }

  /** Reapply against a trusted parent or roll back a committed child. */
  replay(edits:readonly DeliveryEdit[],reverse=false):void {
    for(const edit of edits) {
      if(reverse) this.change(edit.after,edit.before);
      else this.change(edit.before,edit.after);
    }
  }

  /** Pass the unevaluated ordinary instruction to the common K9 rule.
   * A delivery credit by itself is never a Transfer. */
  settle(state:ProtocolState,tx:TransactionContext,network:NetworkId,vin:readonly (DeliveryPoint|null)[]|undefined,
         normalPushes:readonly Buffer[],markerCount:number,legacy:ApplyResult|(()=>ApplyResult)):ApplyResult {
    if (!vin?.length || vin.some(p=>p===null) && (vin.length!==1 || tx.txIndex!==0) ||
        normalPushes.length && tx.inputs.length!==vin.length) throw new Error("DELIVERY_INPUT_EVIDENCE_REQUIRED");
    const raw=markerCount===1 && normalPushes.length===1 && normalPushes[0]![4]===DELIVERY_VERSION
      ? normalPushes[0]! : null;
    const effect=settleDeliveries(state,tx,network,vin,key=>this.get(key),raw,legacy);
    this.record(tx.txid,tx.txIndex,effect,raw);
    return effect.result;
  }

  record(txid:string,txIndex:number,effect:DeliveryEffect,raw:Buffer|null,grantActive?:boolean) {
    for(const row of effect.spent) if(row) this.change(row,null);
    for(const row of effect.created) this.change(null,row);
    // Preserve NO_OP evidence even if all delivery inputs disappeared in a reorg.
    if(effect.spent.some(Boolean) || effect.created.length || raw?.[6]===7 || raw?.[6]===8) {
      this.events.push({txid,txIndex,effect,...(grantActive!==undefined?{grantActive}:{})});
    }
  }
}

/** One writer per SQLite connection. The overlay is reset on durable commit or
 * restoration of a failed checkpoint. Never expose it to a read-only follower. */
export class DeliverySession {
  private working:DeliveryBlock;
  private readonly pending: {height:number;hash:string;activities:readonly DeliveryActivity[]}[]=[];
  constructor(readonly activationHeight:number, readonly network:NetworkId, readonly base:DeliveryReader) {
    if (!Number.isInteger(activationHeight) || activationHeight<0 || activationHeight>0xffffffff)
      throw new Error("DELIVERY_ACTIVATION_INVALID");
    this.working=new DeliveryBlock(base);
  }
  get view(){return this.working;}
  get blocks(){return this.pending as readonly typeof this.pending[number][];}
  advance(height:number,hash:string,block:DeliveryBlock){
    this.working.replay(block.changes);
    this.pending.push({height,hash,activities:block.activities});
  }
  rewind(edits:readonly DeliveryEdit[]){
    this.working.replay(edits,true);
    this.pending.pop();
  }
  reset(){
    this.working=new DeliveryBlock(this.base);
    this.pending.length=0;
  }
}

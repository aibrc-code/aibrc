import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { DeliverySession, type DeliveryReader, type DeliveryActivity } from "../engine/delivery-block.js";
import { assertDeliveryRow, deliveryKey, type Delivery } from "@aibrc/protocol";
import type { NetworkId } from "@aibrc/protocol";

type Row = { txid:string; vout:number; asset:string; owner:string; units:string };
function fromRow(r:Row):Delivery {
  if(typeof r.units!=="string" || !/^[1-9][0-9]{0,38}$/.test(r.units)) throw new Error("DELIVERY_ROW_INVALID");
  const d={txidDisplayBytes:r.txid,vout:r.vout,assetId:r.asset,owner:r.owner,amount:BigInt(r.units)};
  assertDeliveryRow(d);
  return d;
}

const D_SCHEMA = `
CREATE TABLE IF NOT EXISTS delivery_outputs(
 txid TEXT NOT NULL,vout INTEGER NOT NULL,asset TEXT NOT NULL,owner TEXT NOT NULL,units TEXT NOT NULL,
 PRIMARY KEY(txid,vout)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS delivery_owner ON delivery_outputs(owner,asset,txid,vout);
CREATE TABLE IF NOT EXISTS delivery_history(
 height INTEGER NOT NULL, block_hash TEXT NOT NULL, tx_index INTEGER NOT NULL, txid TEXT NOT NULL,
 record TEXT NOT NULL, PRIMARY KEY(height,tx_index)
) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS delivery_transaction ON delivery_history(txid);
-- Absence of a credit is only evidence of zero on a fully observed block.
-- A fresh snapshot does not invent coverage before its first observed block.
CREATE TABLE IF NOT EXISTS delivery_coverage(
 height INTEGER PRIMARY KEY, block_hash TEXT NOT NULL, history_digest TEXT NOT NULL
);
`;

/** All statements share the same database transaction as the ordinary snapshot,
 * canonical tip and rollback journal. No per-row network or file access. */
export class SqliteDeliveryRows implements DeliveryReader {
  readonly session: DeliverySession;
  private readonly lookup;
  private readonly scan;
  constructor(private readonly db:DatabaseSync,activationHeight:number,network:NetworkId,write:boolean) {
    if (write) db.exec(D_SCHEMA);
    this.lookup=db.prepare("SELECT txid,vout,asset,owner,units FROM delivery_outputs WHERE txid=? AND vout=?");
    this.scan=db.prepare("SELECT txid,vout,asset,owner,units FROM delivery_outputs ORDER BY txid,vout");
    this.session=new DeliverySession(activationHeight,network,this);
  }
  get(key:string):Delivery|undefined {
    const row=this.lookup.get(key.slice(0,64),Number(key.slice(65))) as Row|undefined;
    return row ? fromRow(row) : undefined;
  }
  *ordered():IterableIterator<Delivery>{
    for(const row of this.scan.iterate()) yield fromRow(row as Row);
  }
  /** Call inside the writer's transaction; reset the session only after COMMIT. */
  flush(height:number,hash:string|null,encode:(data:unknown)=>string){
    const batches=this.session.blocks;
    const last=batches.at(-1);
    if(last && (last.height!==height || last.hash!==hash)) throw new Error("DELIVERY_COMMIT_TIP_MISMATCH");
    const remove=this.db.prepare("DELETE FROM delivery_outputs WHERE txid=? AND vout=? AND asset=? AND owner=? AND units=?");
    const put=this.db.prepare("INSERT INTO delivery_outputs(txid,vout,asset,owner,units) VALUES(?,?,?,?,?)");
    for(const {before,after} of this.session.view.changes) {
      if(before && Number(remove.run(before.txidDisplayBytes,before.vout,before.assetId,before.owner,before.amount.toString()).changes)!==1)
        throw new Error("DELIVERY_COMMIT_PREIMAGE_MISMATCH");
      if(after) put.run(after.txidDisplayBytes,after.vout,after.assetId,after.owner,after.amount.toString());
    }
    this.db.prepare("DELETE FROM delivery_history WHERE height>?").run(height);
    this.db.prepare("DELETE FROM delivery_coverage WHERE height>?").run(height);
    const cover=this.db.prepare("INSERT INTO delivery_coverage(height,block_hash,history_digest) VALUES (?,?,?)");
    const append=this.db.prepare("INSERT INTO delivery_history(height,block_hash,tx_index,txid,record) VALUES(?,?,?,?,?)");
    for(const block of batches) {
      const digest=createHash("sha256");
      for(const event of block.activities) {
        const data=encode(event);
        append.run(block.height,block.hash,event.txIndex,event.txid,data);
        digest.update(data).update("\n");
      }
      cover.run(block.height,block.hash,digest.digest("hex"));
    }
  }
  /** Internal replay only. No public exposure of a raw event or its roots. */
  activity(txid:string,decode:(v:string)=>DeliveryActivity) {
    const r=this.db.prepare("SELECT height,block_hash,tx_index,record FROM delivery_history WHERE txid=?").get(txid);
    if(!r) return null;
    const event=decode(String(r.record));
    if(event.txid!==txid || event.txIndex!==r.tx_index ||
        event.effect.created.some(row=>!deliveryKey(row).startsWith(txid+":"))) throw new Error("DELIVERY_ACTIVITY_INVALID");
    return {height:Number(r.height),hash:String(r.block_hash),event};
  }
}

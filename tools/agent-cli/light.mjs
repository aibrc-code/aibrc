import { AgentKeyProtocol, createProtocolState, MAX_U128 } from '@aibrc/protocol';
import { addressInfo, check, network, since, ReadError } from './chain.mjs';

const assumptions = [
  'Owner balance not checked. Each attempted payment assumes sufficient ordinary balance.',
  'Owner balance at grant creation not checked. A positive balance is assumed.',
  'Asset existence not checked. Each named asset is assumed to exist on this network.',
  'Only the two confirmed address histories were considered. This is not proof of settlement.',
];
function unknown(reason) { return {status:'UNKNOWN',reason,assumptions}; }

// A hypothetical pre-state isolates the grant rules from asset and funding
// checks. Never return this ledger, its balances or its state hash to a caller.
function model(owner, assets) {
  const pre = createProtocolState();
  for (const assetId of assets) {
    pre.assetsById.set(assetId,{assetId,network,locator:{blockHeight:0,txIndex:0}});
    pre.balances.set(assetId+':'+owner.account,MAX_U128);
  }
  return new AgentKeyProtocol({expectedNetwork:network,activationHeight:since},pre);
}

export function replay(owner,agent,events,tip,target) {
  check(owner.account!==agent.account,'SELF_GRANT');
  const unique=new Map();
  for (const event of events) {
    const {chain:c}=event;
    const previous=unique.get(c.txid);
    check(!previous || (previous.chain.height===c.height && previous.chain.blockHash===c.blockHash &&
      previous.chain.txIndex===c.txIndex),'CONFLICTING_TRANSACTION_POSITION');
    unique.set(c.txid,event);
  }
  if (target && !unique.has(target.txid)) return unknown('TRANSACTION_MISSING_FROM_HISTORY');
  const ordered=[...unique.values()].sort((a,b)=>a.chain.height-b.chain.height || a.chain.txIndex-b.chain.txIndex);
  const groups=new Map(), assets=new Set();
  for (const {chain:c,indexed} of ordered) {
    const block=groups.get(c.height) ?? {height:c.height,hash:c.blockHash,transactions:[]};
    check(c.confirmed && c.height<=tip.height && c.blockHash===block.hash &&
      block.transactions.at(-1)?.txIndex!==c.txIndex,'CONFLICTING_TRANSACTION_POSITION');
    block.transactions.push(indexed);
    groups.set(c.height,block);
    if (c.operation==='delegate' && c.authorization.address===owner.address && c.agent.address===agent.address)
      assets.add(c.assetId);
  }
  const machine=model(owner,assets);
  const records=new Map();
  let targetEffect=null;
  for (const block of groups.values()) {
    const result=machine.applyIndexedBlock(block);
    if (result.status!=='APPLIED') return unknown('UPGRADE_REQUIRED');
    for (const tx of result.transactions) {
      const {chain:c}=unique.get(tx.txid);
      const fx=tx.agentKeyEffect;
      if (tx.txid===target?.txid) targetEffect={disposition:fx?.disposition ?? null,reason:tx.result.reason};
      if (c.operation==='delegate' && c.authorization.address===owner.address && c.agent.address===agent.address) {
        if (tx.result.reason==='GRANT_CONTEXT_MISMATCH' || tx.result.reason==='ZERO_OWNER_BALANCE')
          return unknown('PRESTATE_UNCERTAIN');
        if (tx.result.status!=='APPLIED') continue;
        if (fx.replacedGrantId && records.has(fx.replacedGrantId))
          records.get(fx.replacedGrantId).status='REPLACED';
        records.set(c.grantId,{grantId:c.grantId,assetId:c.assetId,txid:c.txid,
          height:c.height,expiry:c.expiry,cap:c.cap,remaining:c.cap,status:fx.grantState});
      } else if (records.has(c.grantId)) {
        if (tx.result.reason==='INSUFFICIENT_BALANCE') return unknown('PRESTATE_UNCERTAIN');
        if (tx.result.status!=='APPLIED') continue;
        const row=records.get(c.grantId);
        row.remaining=fx.remaining; row.status=fx.grantState;
      }
    }
  }
  for (const row of records.values()) {
    const grant=machine.grant(row.grantId);
    if (!grant) { row.remaining=row.status==='EXHAUSTED'?'0':null; continue; }
    // Display the grant at the observed tip, not at its last write.
    row.status=grant.grantE!==machine.ownerEpoch(owner.account)?'OLD_EPOCH':
      tip.height<=grant.height?'IMMATURE':tip.height>grant.expiry?'EXPIRED':'ACTIVE';
    row.remaining=row.status==='OLD_EPOCH'?null:String(grant.remaining);
  }
  return {status:'ESTIMATE_ONLY',owner:owner.address,agent:agent.address,grants:[...records.values()],
    ...(target?{targetEffect}:{}),assumptions};
}

export async function estimate(reader,owner,agent,target) {
  const histories=new Map();
  async function load(person) {
    if (!histories.has(person.address)) histories.set(person.address,await reader.history(person));
    return histories.get(person.address);
  }
  try {
    if (target) {
      if (!target.confirmed) return unknown('UNCONFIRMED');
      if (!target.meetsStructuralChecks) return unknown('INELIGIBLE_INSTRUCTION');
      if (target.operation==='transfer') return unknown('NOT_AGENT_KEY');
      if (target.operation==='revoke_all') {
        if (!agent) return unknown('AGENT_NEEDED_FOR_OWNER_WIDE_REVOCATION');
        owner=addressInfo(target.authorization.address);
      } else {
        let creation=target;
        if (target.operation!=='delegate') {
          const events=await load(addressInfo(target.authorization.address));
          creation=events.find(e=>e.chain.operation==='delegate' && e.chain.grantId===target.grantId)?.chain;
          if (!creation?.meetsStructuralChecks) return unknown('GRANT_ORIGIN_NOT_FOUND');
        }
        owner=addressInfo(creation.authorization.address);
        agent=addressInfo(creation.agent.address);
        if (target.operation==='transfer_for' && target.authorization.address!==agent.address ||
            target.operation==='revoke' && target.authorization.address!==owner.address)
          return unknown('GRANT_PARTIES_DO_NOT_MATCH');
      }
    }
    const events=[...await load(owner),...await load(agent)];
    return replay(owner,agent,events,reader.head,target);
  } catch (err) {
    if (err instanceof ReadError && ['HISTORY_LIMIT','INCOMPLETE_HISTORY'].includes(err.message)) return unknown(err.message);
    throw err;
  }
}

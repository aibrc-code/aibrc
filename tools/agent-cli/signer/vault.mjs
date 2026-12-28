// The agent never receives the signing material. Keep this module in the
// owner's local signer process. The database also holds the retry journal.
import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, scryptSync } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { utils, p2tr, p2wpkh } from '@scure/btc-signer';
import { pubECDSA } from '@scure/btc-signer/utils.js';
import { check, addressInfo } from '../chain.mjs';

export function identity(secret, type) {
  check(type === 'p2wpkh' || type === 'p2tr', 'UNKNOWN_ADDRESS_TYPE');
  const spend = type === 'p2tr' ? p2tr(utils.pubSchnorr(secret)) : p2wpkh(pubECDSA(secret));
  const agent = addressInfo(spend.address);
  check(agent.scriptPubKey === Buffer.from(spend.script).toString('hex'), 'ADDRESS_MISMATCH');
  return { agent, type, spend };
}

function checkDir(dir) {
  check(isAbsolute(dir) && realpathSync(dir) === resolve(dir), 'PRIVATE_DIRECTORY_REQUIRED');
  const info = lstatSync(dir);
  check(info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077), 'PRIVATE_DIRECTORY_REQUIRED');
}
function privateFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    check(info.isFile() && info.uid === process.getuid() && info.nlink === 1 &&
      !(info.mode & 0o077), 'PRIVATE_FILE_REQUIRED');
    return info.size;
  } finally { closeSync(fd); }
}
export function readPolicy(dir) {
  checkDir(dir);
  const path = join(dir, 'policy.json');
  check(privateFile(path) <= 65536, 'INVALID_POLICY');
  return JSON.parse(readFileSync(path, 'utf8'));
}

function database(dir, init) {
  checkDir(dir);
  const path = join(dir, 'agent.sqlite');
  if (init) closeSync(openSync(path, 'wx', 0o600));
  privateFile(path);
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
  return db;
}

function unlockKey(pass, salt) {
  check(Buffer.isBuffer(pass) && pass.length >= 16 && pass.length <= 1024, 'UNLOCK_INPUT_REQUIRED');
  return scryptSync(pass, salt, 32, { N:131072, r:8, p:1, maxmem:192*1024*1024 });
}
const aad = (type,address) => Buffer.from('aibrc-agent-v1/mainnet/'+type+'/'+address);

export function initialize(dir,type,pass) {
  check(isAbsolute(dir) && ['p2wpkh','p2tr'].includes(type), 'INVALID_INIT');
  const salt = randomBytes(32), iv = randomBytes(12);
  const key = unlockKey(pass,salt);
  const secret = utils.randomPrivateKeyBytes();
  let db;
  try {
    const {agent} = identity(secret,type);
    const cipher = createCipheriv('aes-256-gcm',key,iv);
    cipher.setAAD(aad(type,agent.address));
    const sealed = Buffer.concat([cipher.update(secret),cipher.final()]);
    mkdirSync(dir,{mode:0o700}); // exclusive creation, no overwrite or automatic reset
    db = database(dir,true);
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE vault (id INTEGER PRIMARY KEY CHECK(id=1), type TEXT, address TEXT, salt BLOB, iv BLOB, sealed BLOB, tag BLOB);
      CREATE TABLE orders (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, intent TEXT NOT NULL,
        txid TEXT NOT NULL UNIQUE, receipt TEXT NOT NULL, status TEXT NOT NULL, height INTEGER, block_hash TEXT);
      CREATE UNIQUE INDEX one_pending ON orders ((1)) WHERE height IS NULL;
      CREATE TABLE used (outpoint TEXT PRIMARY KEY, id TEXT NOT NULL);
    `);
    db.prepare('INSERT INTO vault VALUES (1,?,?,?,?,?,?)').run(type,agent.address,salt,iv,sealed,cipher.getAuthTag());
    db.exec('COMMIT');
    const fd=openSync(dir,'r');
    try {fsyncSync(fd);} finally {closeSync(fd);}
    return {network:'mainnet',type,address:agent.address};
  } finally {secret.fill(0);key.fill(0);db?.close();}
}

// Preserve old request rows. A pre-upgrade row has no signed bytes and can
// only be observed or resolved with a confirmed conflicting owner return.
function recoverySchema(db) {
  db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS signed_records (
      kind TEXT, id TEXT, txid TEXT NOT NULL UNIQUE, sealed BLOB NOT NULL,
      PRIMARY KEY(kind,id)
    );
    CREATE TABLE IF NOT EXISTS owner_returns (
      id TEXT PRIMARY KEY, txid TEXT NOT NULL UNIQUE, intent TEXT NOT NULL,
      receipt TEXT NOT NULL, payment TEXT, status TEXT NOT NULL, height INTEGER, block_hash TEXT
    );
    CREATE TABLE IF NOT EXISTS return_coins (outpoint TEXT PRIMARY KEY, id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS owner_binding (id INTEGER PRIMARY KEY CHECK(id=1), address TEXT NOT NULL);
    COMMIT;
  `);
}

// Use a separate key and bind the complete journal identity, including the
// immutable receipt. A stripped TXID alone does not cover witness bytes.
function material(db,address,materialKey) {
  function binding(kind,row) {
    return Buffer.from(JSON.stringify(['agent-retry-v1',address,kind,row.id,row.txid,row.intent,row.receipt,row.payment??null]));
  }
  return {
    save(kind,row,raw) {
      check(db.isTransaction,'JOURNAL_TRANSACTION_REQUIRED');
      const iv=randomBytes(12);
      const cipher=createCipheriv('aes-256-gcm',materialKey,iv);
      cipher.setAAD(binding(kind,row));
      const data=Buffer.concat([iv,cipher.update(raw,'hex'),cipher.final(),cipher.getAuthTag()]);
      db.prepare('INSERT INTO signed_records VALUES (?,?,?,?)').run(kind,row.id,row.txid,data);
    },
    original(kind,row) {
      const data=db.prepare('SELECT sealed FROM signed_records WHERE kind=? AND id=? AND txid=?')
        .get(kind,row.id,row.txid)?.sealed;
      check(data,'ORIGINAL_UNAVAILABLE');
      const decipher=createDecipheriv('aes-256-gcm',materialKey,data.subarray(0,12));
      decipher.setAAD(binding(kind,row));
      decipher.setAuthTag(data.subarray(-16));
      const bytes=Buffer.concat([decipher.update(data.subarray(12,-16)),decipher.final()]);
      try {return bytes.toString('hex');} finally {bytes.fill(0);}
    }
  };
}

export function openVault(dir,pass) {
  const db = database(dir,false);
  let key, secret, partial;
  try {
    const row = db.prepare('SELECT * FROM vault WHERE id=1').get();
    key = unlockKey(pass,row.salt);
    const cipher = createDecipheriv('aes-256-gcm',key,row.iv);
    cipher.setAAD(aad(row.type,row.address));
    cipher.setAuthTag(row.tag);
    partial=cipher.update(row.sealed);
    secret = Buffer.concat([partial,cipher.final()]);
    const info = identity(secret,row.type);
    check(info.agent.address===row.address,'KEY_ADDRESS_MISMATCH');
    db.prepare('SELECT seq FROM orders LIMIT 1').get();
    recoverySchema(db);
    const materialKey=Buffer.from(hkdfSync('sha256',key,row.salt,'aibrc-retry-v1',32));
    return {db, ...info, ...material(db,row.address,materialKey), sign(tx) {
      check(tx.sign(secret) === tx.inputsLength, 'SIGNING_FAILED');
      tx.finalize();
    }, close() { materialKey.fill(0);secret.fill(0);db.close(); }};
  } catch (err) {
    secret?.fill(0);db.close();throw err;
  } finally { partial?.fill(0);key?.fill(0); }
}

import {
  NetworkId, MAX_U128, encodeTransfer, decodeTransfer,
  classifyScriptPubKey, extractAibrcPayloadFromScript, extractAibrcPayloadsFromOutputs,
  classifyExtractedAibrcTransaction, namePolicyContextForBlock, NAME_POLICY_V1_SCHEDULE,
  deriveInputSighashType, validateDeploy,
} from './aibrc-protocol.browser.js';

export const MEMPOOL_API_BASE = 'https://mempool.space/api';
export const BTC_TO_RECIPIENT_SATS = 546;
export const OKX_BTC_VALUE = '0.00000546'; // OKX send.value is BTC, not satoshis.
// Expected receiver position; checked against each returned transaction.
export const UNISAT_RECEIVER_OUTPUT_INDEX = 0;
const HEX64 = /^[0-9a-f]{64}$/i;
const alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

export function parseTokenAmount(value) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d{1,8})?$/.test(value) || value.length > 48)
    throw new Error('Enter a token amount with up to 8 decimal places, without spaces or exponents.');
  const [whole, fraction = ''] = value.split('.');
  const amount = BigInt(whole) * 100000000n + BigInt(fraction.padEnd(8, '0'));
  if (amount < 1n || amount > MAX_U128) throw new Error('Amount is outside the protocol range.');
  return amount;
}

export function formatTokens(amount) {
  const fraction = (amount % 100000000n).toString().padStart(8, '0').replace(/0+$/, '');
  return `${amount / 100000000n}${fraction ? `.${fraction}` : ''}`;
}

// BIP173/BIP350: validate the full address, then apply AIBRC's supported scripts.
export function decodeAddress(value) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 90 ||
      value !== value.toLowerCase() && value !== value.toUpperCase())
    throw new Error('Invalid Bitcoin address length or mixed case.');
  const text = value.toLowerCase(), split = text.lastIndexOf('1');
  if (split < 1 || split + 7 > text.length || text.slice(0, split) !== 'bc')
    throw new Error('Use a Bitcoin mainnet P2WPKH (bc1q) or Taproot (bc1p) address.');
  const data = [...text.slice(split + 1)].map(c => alphabet.indexOf(c));
  if (data.some(n => n < 0)) throw new Error('Invalid Bitcoin address characters.');
  const hrp = text.slice(0, split);
  const expanded = [...hrp].map(c => c.charCodeAt(0) >> 5)
    .concat([0], [...hrp].map(c => c.charCodeAt(0) & 31));
  let check = 1;
  const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  for (const n of [...expanded, ...data]) {
    const top = check >>> 25;
    check = (check & 0x1ffffff) << 5 ^ n;
    for (let i = 0; i < 5; i++) if (top >>> i & 1) check ^= generators[i];
  }
  const version = data[0];
  if (version > 16 || (check >>> 0) !== (version === 0 ? 1 : 0x2bc830a3))
    throw new Error('Invalid Bitcoin address checksum or witness encoding.');
  const bytes = []; let accumulator = 0, bits = 0;
  for (const n of data.slice(1, -6)) {
    accumulator = (accumulator << 5 | n) & 4095; bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push(accumulator >>> bits & 255); }
  }
  if (bits >= 5 || (accumulator << (8 - bits) & 255) !== 0)
    throw new Error('Invalid Bitcoin address padding.');
  if (!(version === 0 && bytes.length === 20 || version === 1 && bytes.length === 32))
    throw new Error('This tool supports P2WPKH and P2TR only; P2WSH and other scripts are unsupported.');
  const scriptPubKey = `${version === 0 ? '0014' : '5120'}${bytes.map(b => b.toString(16).padStart(2, '0')).join('')}`;
  if (classifyScriptPubKey(scriptPubKey) === 'UNSUPPORTED') throw new Error('Unsupported account script.');
  return { address: text, scriptPubKey };
}

export function parseLocator(value) {
  if (!/^\d{1,10}:\d{1,5}$/.test(value)) throw new Error('Use height:txIndex, for example 976720:1.');
  const [blockHeight, txIndex] = value.split(':').map(Number);
  if (blockHeight > 0xffffffff || txIndex > 0xffff) throw new Error('Asset locator is outside the protocol range.');
  return { blockHeight, txIndex };
}

export function transactionIndex(txids, txid) {
  if (!Array.isArray(txids) || !HEX64.test(txid)) throw new Error('Invalid block transaction list or txid.');
  const index = txids.findIndex(id => typeof id === 'string' && id.toLowerCase() === txid.toLowerCase());
  if (index < 0 || index > 0xffff || txids.filter(id => typeof id === 'string' && id.toLowerCase() === txid.toLowerCase()).length !== 1)
    throw new Error('The deploy transaction has no unique supported position in this block.');
  return index;
}

export function encodeIntent({ wallet, sender, recipient, amountText, locator }) {
  if (!['okx', 'unisat'].includes(wallet)) throw new Error('Select UniSat or OKX Wallet.');
  const from = decodeAddress(sender), to = decodeAddress(recipient), amount = parseTokenAmount(amountText);
  const receiverOutputIndex = wallet === 'okx' ? 0 : UNISAT_RECEIVER_OUTPUT_INDEX;
  const payload = encodeTransfer({ network: NetworkId.MAINNET, authInputIndex: 0,
    assetLocator: locator, allocations: [{ receiverOutputIndex, amount }] });
  const decoded = decodeTransfer(payload);
  if (decoded.network !== NetworkId.MAINNET || decoded.authInputIndex !== 0 ||
      decoded.allocations[0].amount !== amount || decoded.allocations[0].receiverOutputIndex !== receiverOutputIndex)
    throw new Error('Transfer payload did not round-trip.');
  return Object.freeze({ wallet, sender: from.address, senderScript: from.scriptPubKey,
    recipient: to.address, recipientScript: to.scriptPubKey, amount: amount.toString(),
    tokens: formatTokens(amount), locator: Object.freeze({ ...locator }), receiverOutputIndex,
    payloadHex: payload.toString('hex') });
}

export function walletSendRequest(intent) {
  if (intent.wallet === 'okx') return { method: 'send', args: [{ from: intent.sender,
    to: intent.recipient, value: OKX_BTC_VALUE, memo: intent.payloadHex, memoPos: 1 }] };
  if (intent.wallet === 'unisat') return { method: 'sendBitcoin',
    args: [intent.recipient, BTC_TO_RECIPIENT_SATS, { memo: intent.payloadHex }] };
  throw new Error('Unsupported wallet.');
}

export function walletTxid(wallet, result) {
  const value = wallet === 'okx' ? result?.txhash : result;
  if (typeof value !== 'string' || !HEX64.test(value)) throw new Error('Wallet did not return a valid transaction ID.');
  return value.toLowerCase();
}

export function verifyBroadcast(tx, intent, txid) {
  const errors = [];
  if (!tx || tx.txid?.toLowerCase() !== txid) errors.push('Transaction ID mismatch.');
  const outputs = Array.isArray(tx?.vout) ? tx.vout : [];
  const markers = outputs.filter(o => typeof o.scriptpubkey === 'string' && /^6a/i.test(o.scriptpubkey));
  if (markers.length !== 1) errors.push('Expected exactly one OP_RETURN output.');
  else {
    const extracted = extractAibrcPayloadFromScript(markers[0].scriptpubkey);
    if (extracted.status !== 'VALID_AIBRC_PAYLOAD' || extracted.payload.toString('hex') !== intent.payloadHex)
      errors.push('AIBRC payload mismatch.');
    else {
      try { decodeTransfer(extracted.payload); } catch { errors.push('AIBRC Transfer could not be decoded.'); }
    }
  }
  const receiver = outputs[intent.receiverOutputIndex];
  if (receiver?.scriptpubkey?.toLowerCase() !== intent.recipientScript) errors.push('Recipient script mismatch.');
  if (receiver?.value !== BTC_TO_RECIPIENT_SATS) errors.push('Recipient BTC amount mismatch.');
  if (tx?.vin?.[0]?.prevout?.scriptpubkey?.toLowerCase() !== intent.senderScript) errors.push('Authorization input script mismatch.');
  return { ok: errors.length === 0, errors };
}

export function parsePrefill(search) {
  const params = new URLSearchParams(search);
  if (![...params.keys()].length) return {};
  const allowed = new Set(['v', 'asset', 'amount', 'to']);
  if (params.get('v') !== '1' || [...params.keys()].some(key => !allowed.has(key) || params.getAll(key).length !== 1))
    throw new Error('Unsupported or duplicate link parameters. Use v=1, asset, amount and to.');
  return { asset: params.get('asset') ?? '', amount: params.get('amount') ?? '', to: params.get('to') ?? '' };
}

export const WALLET_NOT_FOUND = 'Open this page in UniSat or OKX Wallet, or install their browser extension.';
const WRONG_NETWORK = 'Switch your wallet to Bitcoin mainnet.';
const WALLET_CHANGED = 'Wallet changed. Connect again.';
const NOT_DEPLOY = "This transaction is not an AIBRC deploy. Paste the asset's deploy (root) transaction ID.";
const walletNames = { unisat: 'UniSat', okx: 'OKX Wallet' };

export function walletProviders(browser) {
  return { unisat: browser.unisat, okx: browser.okxwallet?.bitcoin };
}

function usableSingleWallet(wallet, provider) {
  return wallet === 'okx'
    ? typeof provider?.connect === 'function' && typeof provider?.send === 'function'
    : typeof provider?.requestAccounts === 'function' && typeof provider?.sendBitcoin === 'function';
}

export async function requestWalletAddress(provider, wallet) {
  if (wallet === 'okx' || typeof provider.requestAccounts !== 'function') return (await provider.connect())?.address;
  return (await provider.requestAccounts())?.[0];
}

export async function addressOf(provider, wallet, connectionAddress) {
  let address;
  if (typeof provider.getAccounts === 'function') {
    try {
      const accounts = await provider.getAccounts();
      address = Array.isArray(accounts) ? accounts[0] : accounts;
    } catch { /* Some app-injected providers only expose the result of connect. */ }
  }
  if (typeof address !== 'string' || !address) {
    address = connectionAddress === undefined ? await requestWalletAddress(provider, wallet) : connectionAddress;
  }
  if (typeof provider.getNetwork === 'function') {
    let network, returned = false;
    try {
      network = await provider.getNetwork();
      returned = true;
    } catch { /* decodeAddress still validates the Bitcoin mainnet address. */ }
    if (returned && !['livenet', 'mainnet'].includes(network)) throw new Error(WRONG_NETWORK);
  }
  return decodeAddress(address).address;
}

const connectionMessages = new Set([
  WALLET_NOT_FOUND, WRONG_NETWORK, WALLET_CHANGED,
  'Invalid Bitcoin address length or mixed case.',
  'Use a Bitcoin mainnet P2WPKH (bc1q) or Taproot (bc1p) address.',
  'Invalid Bitcoin address characters.',
  'Invalid Bitcoin address checksum or witness encoding.',
  'Invalid Bitcoin address padding.',
  'This tool supports P2WPKH and P2TR only; P2WSH and other scripts are unsupported.',
  'Unsupported account script.',
  'This Batch wallet must expose its Bitcoin network.',
  'Wallet returned an unsupported public key.',
]);

export function connectionError(error) {
  if (connectionMessages.has(error?.message)) return error.message;
  if (error?.code === 4001) return 'Wallet connection was rejected.';
  return 'Wallet connection failed. Open your wallet and try again.';
}

// Each mode subscribes to the same page-level scan and provider listeners.
const discoveries = new WeakMap();
export function watchWallets(root, doc, browser, subscriber) {
  let discovery = discoveries.get(root);
  if (!discovery) {
    discovery = createWalletDiscovery(root, doc, browser);
    discoveries.set(root, discovery);
  }
  discovery.subscribe(subscriber);
  return {
    scan: discovery.scan,
    startConnect: name => discovery.startConnect(subscriber, name),
    destroy() {
      if (discovery.unsubscribe(subscriber)) discoveries.delete(root);
    },
  };
}

function createWalletDiscovery(root, doc, browser) {
  const lifecycle = new AbortController(), subscribers = new Set(), registrations = new Map();
  const firstSeen = new Map(), violations = new Map();
  const diagnostics = root.querySelector('#sign-diagnostics');
  const methods = ['connect', 'send', 'requestAccounts', 'getAccounts', 'getNetwork', 'sendBitcoin', 'signPsbt', 'pushPsbt'];
  let poll, connectTimer, connect;
  const now = () => Math.round(browser.performance.now());
  const stopPolling = () => { browser.clearInterval(poll); poll = undefined; };
  const stopConnectTimer = () => { browser.clearTimeout(connectTimer); connectTimer = undefined; };

  function render() {
    if (!diagnostics) return;
    diagnostics.hidden = browser.location.hash !== '#diag';
    if (diagnostics.hidden) return;
    const objects = [
      ['window.unisat', browser.unisat],
      ['window.okxwallet', browser.okxwallet],
      ['window.okxwallet.bitcoin', browser.okxwallet?.bitcoin],
    ];
    const lines = objects.map(([name, provider]) =>
      `${name}: ${firstSeen.has(name) ? `${firstSeen.get(name)} ms` : 'not detected'}\n  ` +
      methods.map(method => `${method}=${typeof provider?.[method] === 'function' ? 'yes' : 'no'}`).join(' · '));
    diagnostics.textContent = [
      'Wallet connection diagnostics (local only)',
      ...lines,
      `CSP violations: ${violations.size ? [...violations].map(([key, count]) => `${key} × ${count}`).join('\n  ') : 'none'}`,
      `Last Connect: ${connect?.text ?? 'not started'}`,
    ].join('\n');
  }

  function scan() {
    const providers = walletProviders(browser);
    for (const [name, object] of [
      ['window.unisat', providers.unisat],
      ['window.okxwallet', browser.okxwallet],
      ['window.okxwallet.bitcoin', providers.okx],
    ]) {
      if (object && !firstSeen.has(name)) firstSeen.set(name, now());
    }
    for (const provider of Object.values(providers)) {
      if (typeof provider?.on !== 'function' || registrations.has(provider)) continue;
      const listener = () => {
        for (const watcher of subscribers) watcher.changed(provider);
      };
      const events = [];
      for (const event of ['accountsChanged', 'accountChanged', 'networkChanged']) {
        try { provider.on(event, listener); events.push(event); } catch { /* Events vary by wallet. */ }
      }
      registrations.set(provider, { listener, events });
    }
    for (const watcher of subscribers) watcher.refresh(providers);
    if (Object.entries(providers).every(([wallet, provider]) => usableSingleWallet(wallet, provider))) stopPolling();
    render();
    return providers;
  }

  const options = { signal: lifecycle.signal };
  for (const event of ['load', 'pageshow', 'focus', 'hashchange']) browser.addEventListener(event, scan, options);
  doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'visible') scan(); }, options);
  doc.addEventListener('securitypolicyviolation', event => {
    const directive = typeof event.effectiveDirective === 'string' && /^[a-z-]+$/.test(event.effectiveDirective)
      ? event.effectiveDirective : 'unknown directive';
    let origin = '(no URL)';
    try {
      const url = new URL(event.blockedURI);
      origin = url.host ? `${url.protocol}//${url.host}` : url.protocol;
    } catch { /* Inline events and opaque origins have no protocol/host. */ }
    const key = `${directive} ${origin}`;
    violations.set(key, (violations.get(key) ?? 0) + 1);
    render();
  }, options);

  return {
    scan,
    subscribe(watcher) {
      subscribers.add(watcher);
      const providers = scan();
      if (subscribers.size !== 1 || Object.entries(providers).every(([wallet, provider]) => usableSingleWallet(wallet, provider))) return;
      const end = now() + 10000;
      poll = browser.setInterval(() => {
        scan();
        if (now() >= end) stopPolling();
      }, 350);
    },
    unsubscribe(watcher) {
      subscribers.delete(watcher);
      if (connect?.watcher === watcher) stopConnectTimer();
      if (subscribers.size) return false;
      stopPolling();
      stopConnectTimer();
      lifecycle.abort();
      for (const [provider, { listener, events }] of registrations) {
        const remove = provider.removeListener ?? provider.off;
        if (typeof remove !== 'function') continue;
        for (const event of events) {
          try { remove.call(provider, event, listener); } catch { /* Wallet was replaced or unloaded. */ }
        }
      }
      registrations.clear();
      return true;
    },
    startConnect(watcher, name) {
      stopConnectTimer();
      const record = { watcher, text: `${name}: started · waiting` };
      connect = record;
      render();
      connectTimer = browser.setTimeout(() => {
        record.text = `${name}: started · still waiting after 30 seconds`;
        render();
      }, 30000);
      return result => {
        if (connect !== record || !subscribers.has(watcher)) return;
        stopConnectTimer();
        record.text = `${name}: started · ${result}`;
        render();
      };
    },
  };
}

export function bitcoinReader(fetcher, apiBase, signal, unavailable) {
  return async (path, json = true) => {
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 15000);
    const cancel = () => { clearTimeout(timer); abort.abort(); };
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      const response = await fetcher(`${apiBase}${path}`, { signal: abort.signal,
        credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' });
      if (!response.ok) throw new Error(unavailable(response.status));
      const text = await response.text();
      if (text.length > 8 * 1024 * 1024) throw new Error('Bitcoin response is too large.');
      return json ? JSON.parse(text) : text.trim();
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    }
  };
}

export function releaseNamePolicy(root) {
  const activationHeight = root.dataset.namePolicyActivation;
  return activationHeight === '' ? NAME_POLICY_V1_SCHEDULE : {
    manifestNamePolicyVersion: Number(root.dataset.namePolicyVersion),
    activationHeight: Number(activationHeight),
  };
}

export function assertMainnetDeploy(tx, namePolicy) {
  if (!Array.isArray(tx?.vout) || !tx.vout.every(output => typeof output?.scriptpubkey === 'string'))
    throw new Error(NOT_DEPLOY);
  const outputs = tx.vout.map(output => ({ scriptPubKeyHex: output.scriptpubkey }));
  const extraction = extractAibrcPayloadsFromOutputs(outputs);
  const classified = classifyExtractedAibrcTransaction(extraction, { expectedNetwork: NetworkId.MAINNET, namePolicy });
  if (classified.status !== 'VALID' || classified.instruction.kind !== 'DEPLOY')
    throw new Error(NOT_DEPLOY);
  // Validate the instruction against its Bitcoin inputs and outputs. Asset state
  // and name ownership are evaluated separately by an indexer.
  const instruction = classified.instruction;
  const index = instruction.deployAuthInputIndex, input = tx.vin?.[index], inputs = [];
  try {
    const prevoutScriptPubKeyHex = input?.prevout?.scriptpubkey;
    inputs[index] = {
      prevoutScriptPubKeyHex,
      sighashType: deriveInputSighashType(input?.witness, prevoutScriptPubKeyHex),
    };
  } catch { throw new Error(NOT_DEPLOY); }
  if (validateDeploy(instruction, { inputs, outputs }, undefined, namePolicy) !== 'VALID')
    throw new Error(NOT_DEPLOY);
}

export async function resolveDeploy(read, value, manual, namePolicySchedule) {
  let locator, blockHash, txid;
  if (manual) {
    locator = parseLocator(value);
    blockHash = await read(`/block-height/${locator.blockHeight}`, false);
    if (!HEX64.test(blockHash)) throw new Error('Bitcoin service returned an invalid block hash.');
    txid = await read(`/block/${blockHash}/txid/${locator.txIndex}`, false);
    if (!HEX64.test(txid)) throw new Error('No transaction found at that locator.');
  } else {
    txid = value.toLowerCase();
    if (!HEX64.test(txid)) throw new Error('Enter a 64-character deploy transaction ID.');
  }
  txid = txid.toLowerCase();
  const tx = await read(`/tx/${txid}`);
  const status = tx?.status;
  if (typeof tx?.txid !== 'string' || tx.txid.toLowerCase() !== txid || status?.confirmed !== true ||
      !Number.isInteger(status.block_height) || status.block_height < 0 || status.block_height > 0xffffffff ||
      !HEX64.test(status.block_hash ?? '')) {
    throw new Error('Deploy transaction is not confirmed or its Bitcoin context is unavailable.');
  }
  if (manual && (status.block_height !== locator.blockHeight || status.block_hash.toLowerCase() !== blockHash.toLowerCase()))
    throw new Error('Deployment block changed. Review again.');
  blockHash = status.block_hash.toLowerCase();
  assertMainnetDeploy(tx, namePolicyContextForBlock(namePolicySchedule, status.block_height));
  if (!manual) locator = { blockHeight: status.block_height, txIndex: transactionIndex(await read(`/block/${blockHash}/txids`), txid) };
  return { locator, blockHash, txid };
}

export function startPage({ doc = document, browser = window, fetcher = fetch, apiBase = MEMPOOL_API_BASE } = {}) {
  const root = doc.querySelector('[data-aibrc-sign-tool]');
  if (!root) return;
  const $ = id => root.querySelector(`#sign-${id}`);
  let connected = null, review = null, pending = null, busy = false, attempted = false, revision = 0;
  const lifecycle = new AbortController(), options = { signal: lifecycle.signal };
  const listen = (element, event, handler) => element.addEventListener(event, handler, options);
  const providers = () => walletProviders(browser);
  const namePolicy = releaseNamePolicy(root);
  const read = bitcoinReader(fetcher, apiBase, lifecycle.signal,
    code => `Bitcoin data unavailable (HTTP ${code}). Retry the read; do not send again.`);
  const status = (text, error = false) => { $('status').textContent = text; $('status').dataset.error = String(error); };
  const controls = () => {
    for (const el of root.querySelectorAll('input,select')) el.disabled = busy || attempted;
    $('connect').disabled = busy || attempted;
    $('review').disabled = busy || attempted || !connected;
    $('send').disabled = busy || attempted || !review;
    $('retry').hidden = !pending || pending.phase === 'confirmed';
    $('retry').textContent = pending?.phase === 'unconfirmed' ? 'Refresh confirmation' : 'Check transaction';
    $('retry').disabled = busy;
    $('reset').disabled = busy;
  };
  const invalidate = () => { revision++; review = null; $('confirmation').hidden = true; controls(); };
  const notifyChange = () => {
    invalidate(); connected = null;
    $('connected').textContent = 'Wallet changed. Connect again and review the original transaction if one is pending.';
    if (!pending) status('Wallet account or network changed. The previous review is no longer valid.', true);
    controls();
  };
  const selector = $('wallet');
  const found = new Set();
  const placeholder = doc.createElement('option');
  placeholder.value = ''; placeholder.textContent = 'No supported wallet detected';
  selector.append(placeholder);
  status(WALLET_NOT_FOUND);
  const watcher = watchWallets(root, doc, browser, {
    refresh(current) {
      const selected = selector.value;
      for (const [wallet, provider] of Object.entries(current)) {
        if (found.has(wallet) || !usableSingleWallet(wallet, provider)) continue;
        const option = doc.createElement('option');
        option.value = wallet; option.textContent = walletNames[wallet];
        option.setAttribute('translate', 'no'); option.classList.add('notranslate');
        if (wallet === 'unisat') selector.prepend(option);
        else selector.append(option);
        found.add(wallet);
      }
      if (found.size && placeholder.parentNode) {
        placeholder.remove();
        if (!busy && !connected && !attempted) status('Choose a wallet and connect when ready.');
      }
      if (selected) selector.value = selected;
      controls();
    },
    changed(provider) {
      if (provider === connected?.provider || provider === providers()[selector.value]) notifyChange();
    },
  });
  for (const event of ['focus', 'pointerdown', 'keydown']) listen(selector, event, watcher.scan);
  try {
    const values = parsePrefill(browser.location.search);
    $('asset').value = values.asset ?? ''; $('amount').value = values.amount ?? ''; $('recipient').value = values.to ?? '';
    $('manual').checked = /^\d+:\d+$/.test($('asset').value);
  } catch (error) { status(error.message, true); }
  for (const el of root.querySelectorAll('input,select')) listen(el, 'input', () => {
    invalidate(); if (el === $('wallet')) { connected = null; $('connected').textContent = ''; controls(); }
  });
  listen($('connect'), 'click', async () => {
    if (busy || attempted) return;
    const current = watcher.scan(), wallet = selector.value, provider = current[wallet];
    const finish = watcher.startConnect(walletNames[wallet] ?? 'Single');
    if (!usableSingleWallet(wallet, provider)) {
      status(WALLET_NOT_FOUND); finish(WALLET_NOT_FOUND); return;
    }
    busy = true; controls(); status('Waiting for wallet connection…');
    try {
      const address = await addressOf(provider, wallet, (await requestWalletAddress(provider, wallet)) ?? '');
      if (lifecycle.signal.aborted) return;
      if (wallet !== selector.value || provider !== providers()[wallet]) throw new Error(WALLET_CHANGED);
      connected = { wallet, provider, address }; $('connected').textContent = address;
      status('Connected. Enter the transfer and choose Review.'); finish('connected');
    } catch (error) {
      connected = null;
      $('connected').textContent = '';
      const message = connectionError(error);
      status(message, true); finish(message);
    } finally { busy = false; controls(); }
  });
  listen($('review'), 'click', async () => {
    if (busy || attempted || !connected) return; invalidate(); busy = true; controls(); status('Reading public Bitcoin data…');
    const version = revision, account = connected;
    try {
      const { locator, txid, blockHash } = await resolveDeploy(read, $('asset').value, $('manual').checked, namePolicy);
      const tipText = await read('/blocks/tip/height', false);
      if (!/^\d+$/.test(tipText)) throw new Error('Bitcoin service returned an invalid tip height.');
      const confirmations = Number(tipText) - locator.blockHeight + 1;
      if (!Number.isSafeInteger(confirmations) || confirmations < 1) throw new Error('Block is not on the reported confirmed chain.');
      const intent = encodeIntent({ wallet: account.wallet, sender: account.address,
        recipient: $('recipient').value, amountText: $('amount').value, locator });
      if (version !== revision || connected !== account) throw new Error('Wallet or form changed. Review again.');
      review = { intent, blockHash: blockHash.toLowerCase(), txid: txid.toLowerCase(), version, account };
      $('summary').textContent = `Asset locator ${locator.blockHeight}:${locator.txIndex} (${confirmations} confirmations)\n`+
        `${intent.tokens} tokens = ${intent.amount} base units\nRecipient: ${intent.recipient}\nReceiver output index: ${intent.receiverOutputIndex}\n`+
        'BTC to recipient: 546 sats + network fee set by your wallet\n'+
        `Payload: ${intent.payloadHex}\n`+(confirmations < 6 ? 'Fewer than 6 confirmations: the deployment position can change in a reorganization.\n' : '');
      $('confirmation').hidden = false; status('Review the decoded transfer and the wallet payment before approving.');
    } catch (error) { review = null; status(error.message, true); }
    finally { busy = false; controls(); }
  });
  async function inspectPending() {
    if (!pending) return;
    const current = pending;
    status('Transaction broadcast. Checking the original transaction…');
    try {
      const tx = await read(`/tx/${current.txid}`);
      const result = verifyBroadcast(tx, current.intent, current.txid);
      if (pending !== current) return;
      if (!result.ok) {
        current.phase = 'mismatch';
        status(`${result.errors.join(' ')} The transaction does not match the review. Inspect the original transaction; do not send again.`, true);
      } else if (tx.status?.confirmed === true) {
        current.phase = 'confirmed';
        status('Confirmed on Bitcoin. The transfer instruction matches your review. Check the recipient’s AIBRC balance in a compatible indexer.');
      } else {
        current.phase = 'unconfirmed';
        status('Transaction broadcast. The transfer instruction matches your review. Waiting for Bitcoin confirmation.');
      }
    } catch {
      if (pending === current) {
        current.phase = 'unavailable';
        status('Transaction broadcast. Its details are not available from the Bitcoin data service yet. Check the original transaction again or open it in the explorer; do not send again.');
      }
    }
  }
  listen($('send'), 'click', async () => {
    if (busy || attempted || !review) return;
    const original = review; busy = true; controls(); status('Rechecking the Bitcoin block and wallet…');
    try {
      const hash = await read(`/block-height/${original.intent.locator.blockHeight}`, false);
      if (!HEX64.test(hash)) throw new Error('Bitcoin service returned an invalid block hash.');
      const position = await read(`/block/${hash}/txid/${original.intent.locator.txIndex}`, false);
      if (hash.toLowerCase() !== original.blockHash || position.toLowerCase() !== original.txid) {
        invalidate(); throw new Error('The deployment block or transaction position changed. Review this transfer again.');
      }
      const { wallet, provider, address } = original.account;
      const currentAddress = await addressOf(provider, wallet);
      if (original !== review || original.version !== revision || provider !== providers()[wallet] || currentAddress !== address)
        throw new Error('Wallet or form changed. Review again.');
      const request = walletSendRequest(original.intent); attempted = true; controls(); status('Waiting for your wallet. It builds, signs and broadcasts the transaction.');
      const returned = await provider[request.method](...request.args);
      pending = { txid: walletTxid(wallet, returned), intent: original.intent, phase: 'broadcast' };
      $('transaction').textContent = pending.txid;
      $('explorer').href = `https://mempool.space/tx/${pending.txid}`; $('explorer').hidden = false;
      await inspectPending();
    } catch (error) {
      status(attempted ? `No verified transaction result was received. ${error.message} Check your wallet history before starting a new transfer; do not automatically send again.` : error.message, true);
      if (!attempted) invalidate();
    } finally { busy = false; controls(); }
  });
  listen($('retry'), 'click', async () => { if (busy || !pending) return; busy = true; controls(); try { await inspectPending(); } finally { busy = false; controls(); } });
  listen($('reset'), 'click', () => {
    if (busy) return; attempted = false; pending = null; invalidate(); $('transaction').textContent = ''; $('explorer').hidden = true;
    status('Ready for a new draft. Check your wallet history first if a previous result was unknown.'); controls();
  });
  controls();
  return { destroy() { revision++; lifecycle.abort(); watcher.destroy(); } };
}

if (typeof document !== 'undefined') startPage();

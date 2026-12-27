"""AIP-0009. Pure transition on synthetic, Bitcoin-verified facts.
The transition takes all its inputs from the caller and performs no I/O.
"""
from hashlib import sha256
import json
from struct import unpack

MAX = (1 << 128) - 1
CREATE, MOVE = 7, 8


class Hold(Exception):
    """Caller discards the whole candidate block, including derived indexes."""


class Invalid(Exception):
    """The marker failed. Spent delivery balances still need settlement."""


def require(ok, reason):
    if not ok:
        raise Invalid(reason)


def decode(raw, network, active):
    require(raw[:4] == b"AIBR", "NOT_AIBRC")
    require(len(raw) >= 9, "TRUNCATED_PAYLOAD")
    require(len(raw) <= 480, "PAYLOAD_TOO_LARGE")
    version, net, op, length = unpack(">BBBH", raw[4:9])
    require(net == network, "UNKNOWN_NETWORK")
    require(active and version == 3, "UNKNOWN_VERSION")
    require(op in (CREATE, MOVE), "UNKNOWN_OPCODE")
    body = raw[9:]
    require(len(body) == length, "LENGTH_MISMATCH")
    if op == CREATE:
        require(length == 52, "BAD_LAYOUT")
        auth, asset, vout, amount = unpack(">H32sH16s", body)
        return op, asset.hex(), auth, [(1, vout, int.from_bytes(amount, "big"))]
    require(length in (52, 71), "BAD_LAYOUT")
    legs = []
    for off in range(33, length, 19):
        kind, vout, amount = unpack(">BH16s", body[off:off+19])
        legs.append((kind, vout, int.from_bytes(amount, "big")))
    return op, body[:32].hex(), body[32], legs


def add(table, key, delta):
    amount = table.get(key, 0) + delta
    if not 0 <= amount <= MAX:
        raise Hold("INCONSISTENT_STATE")
    if amount:
        table[key] = amount
    else:
        table.pop(key, None)


def available(s, key):
    return s["b"].get(key, 0) - s["l"].get(key, 0)


def ordinary(s, item, height, signer):
    # Only the shared spendable-balance seam. All other old-path predicates assumed true.
    path, asset, owner, target, amount = item
    key = asset + "/" + owner
    # Synthetic single-grant seam. The AIP-0001 oracle supplies the signer,
    # expiry, epoch, context and replacement predicates outside this example.
    if path == "delegate":
        require(s["b"].get(key, 0) > 0, "ZERO_OWNER_BALANCE")
        s["g"][key + "/" + target] = (height, amount)
        return "DELEGATE", 0, {}, None
    if path == "transfer_for" and "g" in s:
        require(signer is not None, "NOT_GRANT_AGENT")
        group = key + "/" + signer
        require(group in s["g"], "UNKNOWN_GRANT")
        start, remaining = s["g"][group]
        require(height > start, "GRANT_NOT_ACTIVE")
        require(0 < amount <= remaining, "ALLOWANCE_EXCEEDED")
    require(available(s, key) >= amount, "INSUFFICIENT_BALANCE")
    if path == "transfer_for" and "g" in s:
        s["g"][group] = (start, remaining - amount)
    if path == "lock":
        add(s["l"], key, amount)
    elif path in ("transfer", "transfer_for", "conditional"):
        add(s["b"], key, -amount)
        add(s["b"], asset + "/" + target, amount)
    else:
        raise Hold("UNKNOWN_FIXTURE")
    return "ORDINARY", 0, {}, None


def instruction(s, tx, hits, network, active, agent_active, height):
    if tx.get("fault") == "NEEDS_UPGRADE":
        raise Hold("NEEDS_UPGRADE")
    if "fault" in tx:
        raise Invalid(tx["fault"])  # preclassified v1 extraction error
    if "ordinary" in tx:
        if tx["ordinary"][0] in ("transfer_for", "delegate"):
            require(agent_active, "UNKNOWN_VERSION")
        return ordinary(s, tx["ordinary"], height, tx.get("signer"))
    op, full_id, arg, legs = decode(bytes.fromhex(tx.get("wire", "")), network, active)
    asset = s["assets"].get(full_id)
    require(asset is not None, "UNKNOWN_ASSET")
    if op == CREATE:
        owner = tx.get("auth", {}).get(str(arg))
        require(arg < len(tx["vin"]) and owner is not None, "INVALID_AUTH")
    else:
        require(1 <= arg <= 16 and arg <= len(hits), "BAD_COUNT")
        # Slice first. An incidental delivery cannot replace an absent designated one.
        group = [row for row in hits[:arg] if row is not None]
        require(group, "MISSING_DELIVERY")
        require(all(row[0] == asset for row in group), "WRONG_ASSET")
        require(all(row[1] == group[0][1] for row in group), "MIXED_OWNERS")
    total = 0
    used = set()
    for kind, out, qty in legs:
        require(kind in (0, 1), "BAD_KIND")
        require(out < len(tx["out"]) and tx["out"][out] is not None, "BAD_OUTPUT")
        require(out not in used, "DUPLICATE_OUTPUT")
        used.add(out)
        require(qty > 0, "ZERO_AMOUNT")
        total += qty
        require(total <= MAX, "U128_OVERFLOW")
    if op == CREATE:
        key = asset + "/" + owner
        require(available(s, key) >= total, "INSUFFICIENT_BALANCE")
        add(s["b"], key, -total)
        remaining = total
    else:
        remaining = sum(row[2] for row in group)
    created = {}
    # All declared legs, including an unfunded suffix, were validated above.
    for kind, out, limit in legs:
        qty = min(remaining, limit)
        if not qty:
            break
        remaining -= qty
        dest = tx["out"][out]
        if kind == 1:
            created[tx["id"] + ":" + str(out)] = [asset, dest, qty]
        else:
            add(s["b"], asset + "/" + dest, qty)
    if op == CREATE:
        return "CREATE", 0, created, owner
    if remaining:
        add(s["b"], asset + "/" + group[0][1], remaining)
    return "MOVE", arg, created, None


def apply_block(before, block):
    """Return (new state, ordered effects). The caller supplies a verified pre-state.
    vin contains canonical outpoints. out and auth use normalized script-account aliases.
    A Hold never publishes partial state. Copies once per block for standalone use.
    """
    k = block.get("activation")
    active = k is not None and block["height"] >= k
    k1 = block.get("agentActivation")
    agent_active = k1 is not None and block["height"] >= k1
    if (block.get("upgrade") or (active and not block.get("supports", True))
            or (agent_active and not block.get("agentSupports", True))):
        raise Hold("NEEDS_UPGRADE")
    if not block.get("complete", True) or (not active and before["d"]):
        raise Hold("INCOMPATIBLE_VIEW")
    s = {k: dict(v) for k, v in before.items()}
    events = []
    for tx in block["txs"]:
        if not tx.get("evidence", True):
            raise Hold("MISSING_EVIDENCE")
        hits = [s["d"].get(point) for point in tx["vin"]] if active else []
        # wire is the single normally extracted marker, if any. A v3 marker
        # never borrows from its own incidental inputs, even for CREATE.
        if len({p for p, row in zip(tx["vin"], hits) if row}) != sum(bool(r) for r in hits):
            raise Hold("DUPLICATE_INPUT")
        v3 = bytes.fromhex(tx.get("wire", ""))[:5] == b"AIBR\x03"
        if v3 and "ordinary" in tx:
            raise Hold("CONFLICTING_EVIDENCE")
        if not v3:
            for row in hits:
                if row is not None:
                    asset, owner, amount = row
                    add(s["b"], asset + "/" + owner, amount)
        try:
            reason, n, created, origin = instruction(s, tx, hits, block["network"], active, agent_active,
                                                       block["height"])
        except Invalid as exc:
            reason, n, created, origin = str(exc), 0, {}, None
        # Keep a hole at each missing designated position. Later inputs return to their original owners.
        retired = []
        for i, row in enumerate(hits):
            if row is None:
                if i < n:
                    retired.append(None)
            else:
                point = tx["vin"][i]
                retired.append(point)
                del s["d"][point]
                if v3 and i >= n:
                    asset, owner, amount = row
                    add(s["b"], asset + "/" + owner, amount)
        for point, row in created.items():
            if point in s["d"]:
                raise Hold("INCONSISTENT_STATE")
            s["d"][point] = row
        events.append((reason, retired, n, created, origin))
    return s, events


def delivery_state_hash(base, rows):
    """Append sorted D rows to already verified canonical state bytes, then hash once."""
    def hex32(s):
        return isinstance(s, str) and len(s) == 64 and all(c in "0123456789abcdef" for c in s)
    if not isinstance(base, bytes) or not base.endswith(b"}") or len(base) <= 2:
        raise Hold("INCOMPATIBLE_VIEW")
    digest = sha256()
    prev = None
    for txid, vout, asset, owner, units in rows:
        if not (hex32(txid) and type(vout) is int and 0 <= vout <= 65535
                and hex32(asset) and hex32(owner) and isinstance(units, str)
                and 0 < len(units) <= 39 and units.isascii() and units.isdecimal()
                and units[0] != "0" and int(units) <= MAX):
            raise Hold("INVALID_DELIVERY")
        if prev is not None and prev >= (txid, vout):
            raise Hold("UNORDERED_DELIVERY")
        if prev is None:
            digest.update(base[:-1])
            digest.update(b',"deliveries":[')
        else:
            digest.update(b",")
        prev = (txid, vout)
        digest.update(json.dumps([txid, vout, asset, owner, units], separators=(",", ":")).encode())
    digest.update(b"]}" if prev is not None else base)
    return digest.hexdigest()

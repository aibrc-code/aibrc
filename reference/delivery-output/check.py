"""Run from the directory containing vectors.json. Static expectations, no transaction signing."""
from collections import Counter
from itertools import product
import json
from pathlib import Path
import random
from types import ModuleType

import reference as ref


def unique(pairs):
    result = dict(pairs)
    assert len(result) == len(pairs), "duplicate JSON key"
    return result


DATA = json.loads(Path("vectors.json").read_text(), object_pairs_hook=unique)
ASSETS = DATA["assets"]
X = next(key for key, alias in ASSETS.items() if alias == "X")


def supply(state):
    total = Counter()
    for key, amount in state["b"].items():
        assert 0 < amount <= ref.MAX
        total[key.split("/")[0]] += amount
    for key, amount in state["l"].items():
        assert 0 < amount <= state["b"][key]
    for asset, _, qty in state["d"].values():
        assert 0 < qty <= ref.MAX
        total[asset] += qty
    return total


def snapshot(obj):
    return json.dumps(obj, sort_keys=True)


def case(v, oracle):
    init = v["before"]
    assets = {k:val for k,val in ASSETS.items() if val != v.get("absentAsset")}
    s = dict(assets=assets, b=init["b"], d=init["d"], l=init["l"])
    if "g" in init:
        s["g"] = {k:tuple(g) for k,g in init["g"].items()}
    # Only a dependency oracle for BTC. '~' names independent synthetic UTXOs.
    live = set(s["d"])
    live.update(x for ids in v["blocks"] for name in ids
                for x in DATA["transactions"][name]["vin"] if x.startswith("~"))
    reasons, hold = [], None
    for i, ids in enumerate(v["blocks"]):
        txs = [dict(DATA["transactions"][name], id=name) for name in ids]
        block = dict(height=v.get("height", DATA["activation"])+i, network=DATA["network"],
                     activation=v.get("activation", DATA["activation"]), txs=txs,
                     agentActivation=v.get("agentActivation", DATA["agentActivation"]),
                     agentSupports=v.get("agentSupports", True),
                     supports=v.get("supports", True), complete=v.get("complete", True),
                     upgrade=v.get("upgrade", False))
        original = snapshot((s, block))
        try:
            for tx in txs:
                if tx.get("nonfinal") and tx.get("lockHeight", 0) >= block["height"]:
                    raise oracle.Hold("BTC_NOT_FINAL")
                for point in tx["vin"]:
                    if point not in live:
                        raise oracle.Hold("BTC_MISSING_INPUT")
                    live.remove(point)
                live.update(tx["id"] + ":" + str(j) for j,val in enumerate(tx["out"]) if val)
            next_state, events = oracle.apply_block(s, block)
        except oracle.Hold as exc:
            hold = str(exc)
            assert i + 1 == len(v["blocks"])
            break
        finally:
            assert snapshot((s, block)) == original, "input mutated"
        assert supply(next_state) == supply(s)
        # Check designated positions, including holes, independently of balances.
        points = set(s["d"])
        assert len(events) == len(txs)
        for tx, (_, retired, n, created, _) in zip(txs, events):
            assert retired == [p if p in points else None for j, p in enumerate(tx["vin"])
                                if j < n or p in points]
            points.difference_update(tx["vin"])
            points.update(created)
        assert set(next_state["d"]) == points
        s = next_state
        reasons.extend(event[0] for event in events)
    expected = v["expect"]
    actual = dict(b=s["b"], l=s["l"], d=s["d"], reasons=reasons)
    if "g" in s:
        actual["g"] = {k:list(g) for k,g in s["g"].items()}
    assert hold == v.get("hold"), (hold,v.get("hold"))
    assert actual == expected, (actual,expected)


def cases(oracle):
    names = set()
    for v in DATA["vectors"]:
        assert v["name"] not in names
        names.add(v["name"])
        try:
            case(v, oracle)
        except AssertionError as e:
            raise AssertionError(v["name"], *e.args) from e
    return len(names)


def message(n, legs):
    # Independently construct the field sequence for generated tests only.
    body = bytes.fromhex(X) + bytes([n])
    for kind, out, amount in legs:
        body += bytes([kind]) + out.to_bytes(2,"big") + amount.to_bytes(16,"big")
    return (b"AIBR\x03\x03\x08" + len(body).to_bytes(2,"big") + body).hex()


def properties():
    rng = random.Random(9)
    checks = 0
    for n in range(1,18):
        for sample in range(12):
            amounts = [rng.randint(1,1 << 108) for _ in range(n)]
            if sample == 0:
                amounts = [1]*n
            if sample == 1:
                amounts = [ref.MAX-n+1] + [1]*(n-1)
            total = sum(amounts)
            d = {f"i{j}:0":["X","U",q] for j,q in enumerate(amounts)}
            pre = dict(assets=ASSETS,b={},l={},d=d)
            portion = rng.randint(1,total)
            legs = [(0,1,portion)] + ([(1,2,total-portion)] if portion < total else [])
            for mode in ["exact","short","extra","absent","duplicate","wrongKind","lost"]:
                tx = dict(id="child",vin=list(d),out=[None,"P","U"],wire=message(n,legs))
                if mode in ("short","extra"):
                    qty = total - 1 if mode == "short" else total + 1
                    if qty > ref.MAX:
                        tx["wire"] = message(n,[(0,1,total),(1,2,1)])
                    else:
                        tx["wire"] = message(n,[(0,1,qty)])
                if mode == "absent":
                    tx.pop("wire")
                if mode == "duplicate":
                    tx["wire"] = message(n,[(1,2,1),(1,2,max(0,total-1))])
                if mode == "wrongKind":
                    tx["wire"] = message(n,[(2,1,total)])
                if mode == "lost":
                    tx["vin"].insert(0,"fee:0")
                block = dict(activation=500,height=501,network=3,txs=[tx])
                old = snapshot((pre,block))
                result, events = ref.apply_block(pre,block)
                assert snapshot((pre,block)) == old
                assert supply(result) == supply(pre) and not set(d).intersection(result["d"])
                if mode == "exact" and n <= 16:
                    assert result["b"] == {"X/P":portion}
                    assert result["d"] == ({"child:2":["X","U",total-portion]} if portion < total else {})
                elif n <= 16 and mode == "short" and total > 1:
                    assert result["b"] == {"X/P":total-1,"X/U":1} and not result["d"]
                elif n <= 16 and mode == "extra" and total < ref.MAX:
                    assert result["b"] == {"X/P":total} and not result["d"]
                elif n <= 16 and mode == "lost" and n > 1:
                    # First n include a hole. The last real input is returned separately.
                    funded = total-amounts[-1]
                    assert result["b"] == {"X/P":min(funded,portion),"X/U":amounts[-1]}
                    assert result["d"] == ({"child:2":["X","U",funded-portion]} if funded > portion else {})
                else:
                    assert result["b"] == {"X/U":total} and result["d"] == {}
                checks += 1
    return checks


def digests(oracle):
    for v in DATA["digest"]:
        base = v["base"].encode()
        rows = v["rows"]
        assert oracle.delivery_state_hash(base, rows) == v["sha256"], "canonical delivery hash"
        if not rows:
            continue
        for invalid in (rows[::-1], [rows[0], rows[0]], [[*rows[0][:4], "00"]],
                        [[*rows[0][:4], str(2**128)]], [[rows[0][0], 65536, *rows[0][2:]]]):
            try:
                oracle.delivery_state_hash(base, invalid)
            except oracle.Hold:
                continue
            raise AssertionError("invalid canonical D row")


def boundaries():
    raw = bytes.fromhex(DATA["transactions"]["move_001"]["wire"])
    for i in range(len(raw)):
        try:
            ref.decode(raw[:i],3,True)
        except ref.Invalid:
            continue
        raise AssertionError(i)
    assert len(raw) == 80 and ref.decode(raw,3,True) == (8,X,1,[(0,2,60),(1,3,40)])
    for n in (0, 17, 255):
        tx = dict(id="bad",vin=["i:0"],out=[None,"U"],wire=message(n,[(1,1,1)]))
        pre = dict(assets=ASSETS,b={},l={},d={"i:0":["X","U",1]})
        post, events = ref.apply_block(pre,dict(activation=500,height=500,network=3,txs=[tx]))
        assert events[0][0] == "BAD_COUNT" and post["b"] == {"X/U":1}
    print("wire truncated=80 exact=1 bad_count=3")


def split_paths():
    # Compare one fixed graph with all integer reductions of its root quantities.
    # One output is moved in full. The other has a bounded first allocation.
    count = 0
    for width in range(1,5):
        points = [f"root{k}:2" for k in range(width)]
        for amounts in product((1,2), repeat=width):
            total = sum(amounts)
            for first in range(1,total):
                part = (first+1)//2
                legs = [(0,2,part)] + ([(1,3,first-part)] if first>part else [])
                txs = [
                    dict(id="split",vin=points,out=[None,"U","V"],
                         wire=message(width,[(1,1,first),(1,2,total-first)])),
                    dict(id="payV",vin=["split:2","~p:0"],out=[None,"V","P"],
                         wire=message(1,[(0,2,total-first)])),
                    dict(id="payU",vin=["split:1","~q:0"],out=[None,"U","P","U"],
                         wire=message(1,legs))]
                block = dict(activation=500,height=501,network=3,txs=txs)
                for actual in product(*(range(x+1) for x in amounts)):
                    d = {p:["X","U",n] for p,n in zip(points,actual) if n}
                    pre = dict(assets=ASSETS,b={},l={},d=d)
                    state, _ = ref.apply_block(pre,block)
                    assert supply(pre) == supply(state)
                    received = state["b"].get("X/P",0)
                    assert received == min(sum(actual),part) + max(sum(actual)-first,0)
                    shortage = part + total - first - received
                    assert 0 <= shortage <= total - sum(actual)
                    assert not set(state["b"]) - {"X/P"}
                    assert not set(state["d"]) - {"payU:3"}
                    count += 1
    return count


def mutations():
    source = Path("reference.py").read_text()
    changes = [
        ('all_or_nothing', 'require(group, "MISSING_DELIVERY")', 'require(len(group) == arg, "MISSING_DELIVERY")'),
        ('reject_non_exact', 'remaining = sum(row[2] for row in group)', 'remaining = sum(row[2] for row in group)\n        require(remaining == total, "UNBALANCED")'),
        ('reverse_order', 'for kind, out, limit in legs:', 'for kind, out, limit in reversed(legs):'),
        ('drop_surplus', 'if remaining:', 'if False:'),
        ('skip_partial_leg', 'qty = min(remaining, limit)', 'qty = limit if limit <= remaining else 0'),
        ('let_tail_fill_hole', 'if i < n:', 'if False:'),
        ('couple_activation', 'agent_active = k1 is not None and block["height"] >= k1', 'agent_active = active'),
        ('duplicate_state_row', 'prev >= (txid, vout)', 'prev > (txid, vout)'),
        ('forget_delivery_hash', 'return digest.hexdigest()', 'return sha256(base).hexdigest()'),
        ('late_return', 'if not v3:', 'if False:'),
        ('create_prespends_return', 'if not v3:', 'if True:'),
        ('same_block_grant', 'height > start', 'height >= start'),
        ('skip_return', 'if v3 and i >= n:', 'if v3 and i > n:'),
        ('early_activation', 'k is not None and block["height"] >= k', 'k is not None and block["height"] >= k - 1'),
        ('cross_owner', 'row[1] == group[0][1]', 'True'),
        ('skip_all_inputs', 'hits = [s["d"].get(point) for point in tx["vin"]] if active else []', 'hits = [s["d"].get(point) for point in tx["vin"]] if active and "wire" in tx else []'),
    ]
    for name, old, new in changes:
        assert source.count(old) == 1, name
        oracle = ModuleType(name)
        exec(compile(source.replace(old,new), name, "exec"), oracle.__dict__)
        try:
            cases(oracle)
            digests(oracle)
        except AssertionError as exc:
            print("caught",name,"by",exc.args[0])
        else:
            raise AssertionError(name+" survived")
    print("mutations",len(changes))


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("run without optimization")
    print("vectors",cases(ref), "groups", sorted(Counter(v["group"] for v in DATA["vectors"]).items()))
    print("generated",properties(),"seed=9")
    print("split_paths",split_paths())
    digests(ref)
    print("canonical",len(DATA["digest"]))
    boundaries()
    mutations()
    print("PASS")

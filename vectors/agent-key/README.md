# Agent Key conformance vectors

These synthetic fixtures cover the wire format, first failure, grant and
balance changes, result fields, activation, and replay after a fork under
[AIP-0001 v4.3](../../proposals/AIP-0001-delegation-v1.md). Each case has a
stable ID, an input and an independently calculated expected result. The
optional confirmed-query views bind the checks to the published rule text
and to each fixture's chain coordinates.

From the repository root, run all cases with Python 3.10 or later.

```sh
python3 reference/agent-key/reference.py
```

The checker returns a JSON report with `"passed": 149`. See the
[reference oracle guide](../../reference/agent-key/README.md) for selecting
a single case. [Download expectations.json](expectations.json).

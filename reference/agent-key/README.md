# Agent Key reference oracle

The Python standard-library reference evaluates
[AIP-0001 v4.3](../../proposals/AIP-0001-delegation-v1.md) against verified
Bitcoin input facts supplied by the caller. Its fixtures are synthetic. Run
the complete check from the repository root with Python 3.10 or later.

```sh
python3 reference/agent-key/reference.py
```

The command exits 0 and reports 149 matching cases, with query projections
for 128 cases and 132 views. An independent mismatch exits nonzero and
identifies the first field that disagrees. To select one fixed case, run

```sh
python3 reference/agent-key/reference.py verify --case M42
```

The default input is the repository's [Agent Key vectors](../../vectors/agent-key/README.md).
The checker and the vectors link to the SHA-256 of the published AIP.
[Download reference.py](reference.py).

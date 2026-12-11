# Heap Snapshot Service (HSPK/1)

A lightweight heap-snapshot inspection service for the值班内存泄漏 scenario:
load compact binary heap-snapshot packages **by name**, export / overwrite /
delete them, query root-reachable liveness and **deletion-retained bytes**,
stream alive objects sorted by retained bytes, and export a per-root reachable
subpackage that round-trips into an empty database.

Zero npm dependencies — the service is Node.js ≥ 20 built-ins only
(`http`, `zlib`, `crypto`, `fs`). It ships with a strict binary format, a
reference encoder/decoder/CLI, bad-package corpus, a 150,000-object fixture
with cycles / multi-root sharing / an isolated ring, and a self-contained
end-to-end self-check with an independent brute-force oracle.

## Start with Docker Compose

```bash
docker compose up --build -d
curl -s http://127.0.0.1:8080/health
```

The compose file pins `mem_limit: 96m` / `memswap_limit: 96m`, stores packages
in the named volume `heap-snapshot-data` mounted at `/data`, and applies the
16 MiB volume accounting cap (`HSP_VOLUME_LIMIT_BYTES=16777216`). The image
has a Node-based `HEALTHCHECK` and runs as a non-root user.

Stop / remove:

```bash
docker compose down            # keep the volume
docker compose down -v         # delete persisted snapshots
```

## Run directly (no Docker)

```bash
node scripts/gen-samples.mjs                 # (re)generate samples/
HSP_DATA_DIR=./data PORT=8080 node src/server.js
```

## Load the fixtures and explore

```bash
# 150k objects: 100k cycle + 1001-node multi-root shared chain + 49k isolated ring
curl -X PUT --data-binary @samples/good/big-150k.hsp \
  http://127.0.0.1:8080/api/snapshots/big

curl -s http://127.0.0.1:8080/api/snapshots/big | jq '{objects,alive_objects,unreachable_objects}'
# { "objects": 150000, "alive_objects": 101001, "unreachable_objects": 48999 }

# Streaming top retained objects (retained desc, id asc)
curl -N http://127.0.0.1:8080/api/snapshots/big/objects | head -5

# Single object
curl -s http://127.0.0.1:8080/api/snapshots/big/objects/1

# Export the exactly-1000-object share-a subpackage (< 128 KiB)
curl -o share-a.hsp "http://127.0.0.1:8080/api/snapshots/big/export?root=share-a"

# Every malformed fixture is rejected with 422 + stable code + reason
curl -i -X PUT --data-binary @samples/bad/bad-duplicate-id.hsp \
  http://127.0.0.1:8080/api/snapshots/x
```

A convenience loader for all good samples: `scripts/load-samples.sh`
(waits for health, uploads every `samples/good/*.hsp` under its file stem).

## The retained-byte definition

For an alive object **X**, conceptually delete X (node and incident edges),
recompute reachability from all roots, and sum the byte sizes of X plus every
object that becomes unreachable. Unreachable objects record `retained_bytes = 0`.

This is exactly the dominator-subtree weight in a graph augmented with a
virtual root pointing at every root target. The service computes immediate
dominators with an iterative Lengauer–Tarjan algorithm (`O(E·α(N))`, no
recursion), so the 150k fixture (and its cycles) never loops or over-counts
shared references. The self-check compares the service against a direct
per-node deletion simulation on 40 randomized cyclic/shared graphs.

## Binary format HSPK/1

Single-file binary package: `HSPK-V1\0` magic, version/flags (optional zlib),
u32 body length + original length, IEEE CRC-32 trailer, and three strict TLV
sections (roots `name+type+target`, objects `positive id + non-negative
bytes`, directed edges). Strict validation rejects wrong magic, truncation,
trailing bytes, out-of-bounds reads, bad UTF-8, checksum errors, decompression
over-limit, duplicate ids/root names, and dangling edges/root targets — all
with HTTP 422 and a stable code. Full byte-level spec: **[`docs/FORMAT.md`](docs/FORMAT.md)**.
HTTP contract: **[`docs/API.md`](docs/API.md)**.

CLI:

```bash
node src/bin/hspack.js encode spec.json out.hsp [--compress]
node src/bin/hspack.js inspect samples/good/big-150k.hsp
node src/bin/hspack.js decode package.hsp decoded.json
```

## Samples

| Path | Purpose | Size |
|---|---|---:|
| `samples/good/big-150k.hsp` | 150,000 objects: long cycle (`main-cycle`), two-root shared chain (`share-a`/`share-b`), isolated 48,999-node ring | 1,450,567 B (≤ 4 MiB) |
| `samples/good/big-150k.zlib.hsp` | same package zlib-compressed | ~707 KiB |
| `samples/good/share-sub-1000.hsp` | `share-a` reachable subpackage, exactly 1000 objects | 10,053 B (≤ 128 KiB) |
| `samples/good/tiny-cycle.hsp`, `multi-share.hsp`, `isolated-ring.hsp` | small hand-checkable graphs | < 100 B |
| `samples/bad/bad-*.hsp` + `manifest.json` | 17 rejection cases (magic/trunc/trailing/CRC/UTF-8/varint/OOB/dupes/dangling/flags/bomb/empty/garbage) | small |

Sizes are asserted by the generator and the self-check.

## Verification

```bash
scripts/run-selfcheck.sh
```

The self-check (`scripts/selfcheck.mjs`) spawns isolated servers with private
data directories under `mktemp -d /tmp/solo-check.XXXXXXXX` (override with
`--out DIR`), and verifies:

* all 17 bad packages + 9 bad-parameter/unknown cases return 422/404 with the
  exact stable code and reason; PID and snapshot list unchanged after every
  rejection;
* big-fixture counts, global sort order, analytic suffix retained values for
  the cycle and sharing components, isolated-ring zeros, compressed/uncompressed
  equivalence;
* byte-identical full export and root-subpackage export (including equality
  with the shipped 1000-object file and the 128 KiB budget);
* 40 randomized graphs against an independent brute-force deletion oracle for
  list order, every single object's liveness/retained/root set, and root
  subpackages loaded into a separate empty server;
* **pause semantics**: a NDJSON connection paused after its first chunk while
  the snapshot is overwritten, hit by a bad package, and deleted still drains
  the complete old 101,001-line version; new queries read the new state/404;
* restart persistence from the same volume (names, export hash, computed values);
* resource budgets: a dedicated server loading only the 150k sample is checked
  via `/proc/<pid>/status` — anonymous resident memory (`RssAnon`) ≤ 96 MiB
  (measured ~46–54 MiB) and volume bytes ≤ 16 MiB; full VmRSS/HWM/file
  breakdowns are recorded in `verification/selfcheck-report.json` and
  discussed in `verification/REPORT.md`; the Compose file additionally enforces
  `mem_limit: 96m`;
* Docker/Compose artifact and documentation presence.

The latest machine-readable result is `verification/selfcheck-report.json`
and the console log is `verification/selfcheck.log`.

## Layout

```
src/hsp/crc.js        CRC-32
src/hsp/format.js     HSPK/1 codec + strict validation + decompression cap
src/hsp/graph.js      CSR graph, reachability, Lengauer–Tarjan dominators, retained, subpackages
src/hsp/store.js       named registry, atomic volume persistence, quota
src/server.js         HTTP API, NDJSON streaming with backpressure + version pinning
src/bin/hspack.js     CLI
scripts/gen-samples.mjs   fixture/bad-package generator
scripts/selfcheck.mjs     end-to-end verification
scripts/run-selfcheck.sh  mktemp wrapper + report copy
samples/              shipped good + bad packages and manifests
docs/                 API.md and FORMAT.md
verification/         latest self-check report/log
Dockerfile, docker-compose.yml, .dockerignore
```

# Heap Snapshot Service — HTTP API

The service stores named **HSPK/1** binary packages (see [`FORMAT.md`](./FORMAT.md)).
It is a zero-dependency Node.js HTTP service; start it with Docker Compose or
`node src/server.js`. Default listen address `0.0.0.0:8080`; environment
variables:

| Variable | Default | Meaning |
|---|---|---|
| `HOST` | `0.0.0.0` | bind address |
| `PORT` | `8080` | listen port |
| `HSP_DATA_DIR` | `./data` | persistent package volume (files `n_<base64url(name)>.hsp`) |
| `HSP_VOLUME_LIMIT_BYTES` | `16777216` (16 MiB) | max total stored package bytes |
| `HSP_MAX_DECOMPRESSED_BYTES` | `33554432` (32 MiB) | decompression bomb cap |
| `HSP_MAX_UPLOAD_BYTES` | `8388608` (8 MiB) | max raw request body |

All responses are JSON except package export and the NDJSON stream. Success
envelopes include `"ok": true`; errors are
`{"ok":false,"code":"...","reason":"...","error":{"code":...,"message":...}}`.

Canonical prefix is `/api`; `/v1` and no prefix (`/snapshots/...`) are
accepted as aliases.

## Status codes

* `200` success.
* `404` unknown **snapshot name** or unknown **object id**
  (`SNAPSHOT_NOT_FOUND`, `OBJECT_NOT_FOUND`).
* `422` every malformed package, bad parameter, empty name/root, duplicate id,
  dangling reference, checksum/encoding/compression/length failure, or unknown
  root selector — with a stable `code` and human `reason`. The process and all
  previously loaded snapshots are untouched.
* `405` wrong method; `500` only for unexpected server faults.

## Endpoints

### `GET /health`

```json
{ "ok": true, "service": "heap-snapshot", "format": "HSPK/1", "pid": 266,
  "node": "v22.23.4", "uptime_s": 42, "snapshots": 3,
  "volume": { "data_dir": "/data", "used_bytes": 2213197, "limit_bytes": 16777216, "snapshot_count": 3 } }
```

The `pid` is stable for the life of the process; rejected requests never
restart it.

### `GET /api/snapshots`

Lists all loaded snapshots sorted by name with graph statistics and volume
usage.

### `PUT /api/snapshots/{name}` (also `POST`)

Body is the raw HSPK/1 package bytes (`Content-Type: application/octet-stream`).
The name is the URL path segment (percent-encoded UTF-8 allowed; 1–128 chars,
no control characters). `PUT /api/snapshots?name={name}` is an equivalent
form. A new name is created; an existing name is **overwritten atomically**
after the new package has been fully decoded and its graph built.

Response `200`:

```json
{ "ok": true, "replaced": false, "name": "big", "bytes": 1450567,
  "loaded_at": "2026-12-11T00:00:00.000Z",
  "objects": 150000, "edges": 149999, "roots": 3,
  "alive_objects": 101001, "unreachable_objects": 48999,
  "total_bytes": 7350..., "alive_bytes": ...,
  "volume": { "used_bytes": ..., "limit_bytes": 16777216 } }
```

Failure example (one of `samples/bad/manifest.json`):

```
HTTP 422
{ "ok": false, "code": "DUPLICATE_ID",
  "reason": "duplicate object id 1", "error": { "code": "DUPLICATE_ID", "message": "duplicate object id 1" } }
```

### `GET /api/snapshots/{name}`

Snapshot detail incl. `package_bytes` (volume occupancy) and liveness counts.
Unknown name → `404 SNAPSHOT_NOT_FOUND`.

### `DELETE /api/snapshots/{name}`

Deletes the registry entry and the volume file. Unknown name → `404`.
Returns `{"ok":true,"name":"...","deleted":true,"volume":{...}}`.

### `GET /api/snapshots/{name}/export`

Returns the **original stored package bytes** verbatim
(`application/vnd.hspk+package`, `Content-Disposition: attachment`). This is
byte-identical to the upload (SHA-256 stable across restart).

#### Root subpackage: `?root={rootName}`

Exports the reachable subpackage of one root (one root record + closure
objects/edges, original ids preserved). Unknown root → `422 UNKNOWN_ROOT`
with `available_roots`; empty selector → `422 EMPTY_ROOT_NAME`.

Path-style aliases: `GET /api/snapshots/{name}/roots/{root}` and
`GET /api/snapshots/{name}/roots/{root}/export`.

The subpackage is itself a valid HSPK/1 file: loading it into an empty
database reproduces the same liveness/retained results for its graph.

### `GET /api/snapshots/{name}/roots`

Root metadata with `reachable_objects` counts:

```json
{ "ok": true, "name": "big",
  "roots": [ { "name": "main-cycle", "type": "global", "target_id": 1, "reachable_objects": 100000 }, ... ] }
```

### `GET /api/snapshots/{name}/objects` — streaming alive list

Default `format=ndjson`: HTTP `200`, `Content-Type: application/x-ndjson`,
header `X-Stream-Count: <n>`, chunked transfer; one JSON object per line in
the required order (retained bytes descending, id ascending):

```json
{"id":1,"bytes":39,"alive":true,"retained_bytes":4900065}
{"id":2,"bytes":70,"alive":true,"retained_bytes":4900026}
```

Query options:

* `format=json` — one JSON document `{"ok":true,"count":...,"sort":"retained_bytes desc, id asc","objects":[...]}`.
* `include_unreachable=1` — include every object; unreachable items have
  `alive:false,"retained_bytes":0` and sort to the tail by id.

**Version pinning / pause semantics.** A stream captures an immutable graph
version when it starts and honors TCP backpressure. If the client pauses
reading and another request overwrites/deletes the snapshot or uploads a bad
package, the paused connection still delivers the complete old version; every
new request reads the new committed state (or `404` after delete).

### `GET /api/snapshots/{name}/objects/{id}` — single query

`id` must be a positive decimal integer (else `422 BAD_PARAM`); a
well-formed but absent id is `404 OBJECT_NOT_FOUND`.

```json
{ "ok": true, "name": "big",
  "object": { "id": 100003, "bytes": 88, "alive": true,
              "retained_bytes": 488..., "roots": ["share-a", "share-b"] } }
```

For an unreachable object: `"alive": false, "retained_bytes": 0` and
`"roots": []`. `roots` lists the root names whose targets can reach the
object.

## Quick tour

```bash
# Start (Docker)
docker compose up --build -d
curl -s http://127.0.0.1:8080/health

# Load the 150k fixture
curl -X PUT --data-binary @samples/good/big-150k.hsp \
  http://127.0.0.1:8080/api/snapshots/big

# Top retained objects (stream)
curl -N http://127.0.0.1:8080/api/snapshots/big/objects | head

# One object
curl -s http://127.0.0.1:8080/api/snapshots/big/objects/1

# Export a 1000-object root subpackage
curl -o share.hsp "http://127.0.0.1:8080/api/snapshots/big/export?root=share-a"

# Reject a bad package
curl -i -X PUT --data-binary @samples/bad/bad-duplicate-id.hsp \
  http://127.0.0.1:8080/api/snapshots/x
```

Host-only start without Docker:

```bash
node scripts/gen-samples.mjs
HSP_DATA_DIR=./data PORT=8080 node src/server.js
```

## Verification

```bash
scripts/run-selfcheck.sh          # full E2E + brute-force oracle + pause/restart/resource checks
```

The script spawns private servers under a `mktemp -d /tmp/solo-check.XXXXXXXX`
directory, writes `report.json`, and copies the report and log to
`verification/`. See `verification/selfcheck-report.json` for the latest run.

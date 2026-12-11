# HSPK/1 — Heap Snapshot PacKage Binary Format

Version `1`. Implemented by `src/hsp/format.js` (encoder + strict decoder) and
the `hspack` CLI (`src/bin/hspack.js`). All integers are little-endian unless
they are unsigned LEB128 varints. The format is deterministic: encoding the
same logical package twice yields identical bytes (no timestamps, no ordering
freedom beyond the documented section order).

## 1. File container

| Offset | Size | Field | Value |
|---:|---:|---|---|
| 0 | 8 | magic | `48 53 50 4B 2D 56 31 00` — ASCII `HSPK-V1\0` |
| 8 | 2 | `version` (u16LE) | `1` |
| 10 | 1 | `flags` (u8) | bit `0x01` = body is a zlib (RFC 1950) stream; all other bits must be `0` |
| 11 | 1 | `reserved` (u8) | must be `0` |
| 12 | 4 | `body_len` (u32LE) | length of the stored body (compressed length when flag set) |
| 16 | 4 | `orig_len` (u32LE) | length of the uncompressed body |
| 20 | 4 | `reserved2` (u32LE) | must be `0` |
| 24 | `body_len` | body | the three TLV sections below |
| `24 + body_len` | 4 | `crc32` (u32LE) | IEEE CRC-32 of every byte before this field (header + stored body) |

Total file length must equal exactly `24 + body_len + 4`. A shorter file is
`TRUNCATED`; any extra bytes are `TRAILING_BYTES`; a CRC mismatch is
`CHECKSUM_MISMATCH`.

When the compressed flag is set the decoder inflates with a hard output cap
(default `HSP_MAX_DECOMPRESSED_BYTES = 32 MiB`). Exceeding it — declared or
observed — is `DECOMPRESSION_LIMIT`. A corrupt zlib stream is
`BAD_COMPRESSION`.

## 2. Body sections

The body is exactly three TLV sections in fixed order, each exactly once:

```
section := u8 type | uvar payload_len | payload (payload_len bytes)
```

| Type | Section | Payload |
|---:|---|---|
| `1` | roots | root records |
| `2` | objects | object records |
| `3` | edges | edge records |

Unknown section types, missing/duplicate/out-of-order sections, or bytes left
after the third section are rejected (`BAD_SECTION` / `TRAILING_BYTES`).

`uvar` is unsigned LEB128, at most 10 bytes, value ≤ `2^64-1`; an
unterminated or overflowing varint is `BAD_VARINT`. Length fields that run
past their buffer are `OUT_OF_BOUNDS` (or `TRUNCATED` for a short fixed read).

### 2.1 Roots (type 1)

```
uvar root_count                      (1 .. 10000)
repeat root_count:
  uvar name_byte_len                 (1 .. 256)
  bytes name                         strict UTF-8, non-empty
  uvar type_byte_len                 (1 .. 128)
  bytes type                         strict UTF-8, non-empty
  uvar target_object_id              positive; must exist in objects
```

Root names must be unique (`DUPLICATE_ROOT_NAME`). Invalid UTF-8 is
`BAD_UTF8`; empty name/type is `EMPTY_ROOT_NAME` / `EMPTY_ROOT_TYPE`; a
target absent from the object table is `DANGLING_ROOT`.

A root is an entry point that points at one object. Reachability starts from
the set of all root targets.

### 2.2 Objects (type 2)

```
uvar object_count                    (0 .. 300000; practical packages have >= 1)
repeat object_count:
  uvar id                            positive (>= 1), unique
  uvar byte_size                     non-negative (>= 0)
```

A repeated id is `DUPLICATE_ID`; id `0` is `BAD_ID`.

### 2.3 Edges (type 3)

```
uvar edge_count                      (0 .. 2000000)
repeat edge_count:
  uvar src_id                        must exist in objects
  uvar dst_id                        must exist in objects
```

Either endpoint missing is `DANGLING_EDGE` (the reason names the offending id
and edge number). Parallel duplicate edges are legal and preserved.

## 3. Semantics implemented by the service

* **Alive**: an object is alive iff it is reachable from at least one root
  target by directed edges (iterative DFS, cycle-safe). Everything else has
  `alive=false` and `retained_bytes=0`.
* **Retained bytes of an alive object X**: delete X (node and all incident
  edges) and recompute root reachability; `retained(X)` is the sum of
  `byte_size` over X plus every object that becomes unreachable. Equivalently,
  add a virtual root with edges to every root target and take the
  dominator-subtree weight of X (computed with iterative Lengauer–Tarjan).
  Cycles and shared references are handled exactly; shared structure is never
  double counted for a single deletion.
* **List order**: alive items sorted by `retained_bytes` descending, ties by
  original `id` ascending. The NDJSON stream emits this order directly from a
  pinned immutable graph version.
* **Root subpackage**: for root R, take the closure reachable from R's target,
  keep that one root record, all closure objects (original ids/sizes) and all
  edges whose endpoints are in the closure, and encode a fresh HSPK/1 file.
  Loading that file into an empty database yields the same answers as the
  oracle over the subgraph.

## 4. Error codes returned as HTTP 422

`BAD_MAGIC`, `BAD_VERSION`, `BAD_FLAGS`, `BAD_HEADER`, `EMPTY_PACKAGE`,
`EMPTY_BODY`, `EMPTY_ROOTS`, `EMPTY_ROOT_NAME`, `EMPTY_ROOT_TYPE`,
`DUPLICATE_ROOT_NAME`, `DUPLICATE_ID`, `BAD_ID`, `BAD_ROOT_TARGET`,
`DANGLING_EDGE`, `DANGLING_ROOT`, `BAD_UTF8`, `BAD_VARINT`, `TRUNCATED`,
`TRAILING_BYTES`, `OUT_OF_BOUNDS`, `CHECKSUM_MISMATCH`, `BAD_COMPRESSION`,
`DECOMPRESSION_LIMIT`, `BAD_SECTION`, `TOO_LARGE`, `PACKAGE_TOO_LARGE`,
`VOLUME_LIMIT_EXCEEDED`, `BAD_PARAM`, `EMPTY_NAME`, `UNKNOWN_ROOT`.

Every error body is:

```json
{ "ok": false, "code": "BAD_MAGIC", "reason": "bad magic: expected HSPK-V1 package signature",
  "error": { "code": "BAD_MAGIC", "message": "..." } }
```

Validation is all-or-nothing: a rejected upload never touches the registry or
the volume, and the process PID is unchanged.

## 5. Reference tooling

```bash
# Build a package from a small JSON description:
node src/bin/hspack.js encode spec.json out.hsp [--compress]

# Inspect / decode:
node src/bin/hspack.js inspect samples/good/big-150k.hsp
node src/bin/hspack.js decode package.hsp decoded.json

# Regenerate every shipped sample and bad package:
node scripts/gen-samples.mjs
```

`spec.json` shape:

```json
{
  "roots":   [ { "name": "main", "type": "global", "target": 1 } ],
  "objects": [ { "id": 1, "bytes": 128 } ],
  "edges":   [ [1, 2] ]
}
```

The shipped 150,000-object fixture is `samples/good/big-150k.hsp`
(1,450,567 bytes, under the 4 MiB budget) with a zlib twin
`big-150k.zlib.hsp`; the `share-a` root subpackage is exactly 1,000 objects
and 10,053 bytes (under the 128 KiB budget). Bad packages with their
expected codes are listed in `samples/bad/manifest.json`.

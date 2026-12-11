// Snapshot graph: compact typed-array storage, root reachability and the
// "delete this alive object and sum everything that becomes unreachable"
// retained-byte metric.
//
// The deletion definition is exactly the dominator-subtree weight in the
// flow graph augmented with a virtual root V that has edges to every root
// target: an object Y becomes unreachable after deleting X iff every path
// from V to Y passes through X, i.e. X dominates Y (X included). We compute
// immediate dominators with the iterative Lengauer-Tarjan algorithm
// (cycle-safe, O(E alpha(N))).
//
// The constructor consumes a compact descriptor (u64 id/size arrays and
// u64 edge-id arrays); the service loads packages through src/hsp/load.js
// so a 150k-object graph stays well inside the 96 MiB resident budget.

import {
  HspFormatError,
  Writer,
  wrapPackage,
  section,
  SECTION_ROOTS,
  SECTION_OBJECTS,
  SECTION_EDGES,
} from './format.js';

const MAX_U64 = 0xffffffffffffffffn;

function cmpBig(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// CSR from dense index arrays. `nodeCount` is the number of vertices.
function buildCsr(nodeCount, src, dst) {
  const offset = new Int32Array(nodeCount + 1);
  for (let i = 0; i < src.length; i++) offset[src[i] + 1]++;
  for (let i = 1; i <= nodeCount; i++) offset[i] += offset[i - 1];
  const cursor = new Int32Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) cursor[i] = offset[i];
  const to = new Int32Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const s = src[i];
    to[cursor[s]++] = dst[i];
  }
  return { offset, to };
}

// Adapt the plain BigInt record shape returned by decodePackage (CLI,
// generator and tests) to the compact constructor descriptor.
export function graphFromDecoded(decoded) {
  const N = decoded.objects.length;
  const E = decoded.edges.length;
  const ids = new BigUint64Array(N);
  const sizes = new BigUint64Array(N);
  decoded.objects.forEach((o, i) => {
    ids[i] = o.id;
    sizes[i] = o.bytes;
  });
  const edgeIdSrc = new BigUint64Array(E);
  const edgeIdDst = new BigUint64Array(E);
  decoded.edges.forEach((e, i) => {
    edgeIdSrc[i] = e.src;
    edgeIdDst[i] = e.dst;
  });
  return new SnapshotGraph({
    roots: decoded.roots.map((r) => ({ name: r.name, type: r.type, targetId: r.target })),
    ids, sizes, edgeIdSrc, edgeIdDst,
  });
}

export class SnapshotGraph {
  constructor(desc) {
    this.roots = desc.roots.map((r) => ({ name: r.name, type: r.type, targetId: r.targetId }));
    const N = desc.ids.length;
    this.N = N;
    this.ids = desc.ids;     // BigUint64Array original object ids
    this.bytes = desc.sizes; // BigUint64Array per-object byte sizes

    // Sorted id permutation: O(log N) id lookup + duplicate detection.
    const perm = Array.from({ length: N }, (_, i) => i);
    perm.sort((a, b) => cmpBig(this.ids[a], this.ids[b]));
    this.idSorted = Int32Array.from(perm);
    for (let i = 1; i < N; i++) {
      const prev = this.idSorted[i - 1];
      const cur = this.idSorted[i];
      if (this.ids[prev] === this.ids[cur]) {
        throw new HspFormatError('DUPLICATE_ID', `duplicate object id ${this.ids[cur].toString()}`);
      }
    }

    // Resolve edges (original u64 ids -> dense indices), preserving order.
    const E = desc.edgeIdSrc.length;
    this.E = E;
    this.edgeSrc = new Int32Array(E);
    this.edgeDst = new Int32Array(E);
    for (let i = 0; i < E; i++) {
      const s = this.indexOfIdBig(desc.edgeIdSrc[i]);
      if (s < 0) {
        throw new HspFormatError('DANGLING_EDGE', `edge #${i + 1} source id ${desc.edgeIdSrc[i].toString()} is not an object`);
      }
      const t = this.indexOfIdBig(desc.edgeIdDst[i]);
      if (t < 0) {
        throw new HspFormatError('DANGLING_EDGE', `edge #${i + 1} destination id ${desc.edgeIdDst[i].toString()} is not an object`);
      }
      this.edgeSrc[i] = s;
      this.edgeDst[i] = t;
    }

    // Resolve root targets.
    const rootTargetSet = new Set();
    for (const r of this.roots) {
      const idx = this.indexOfIdBig(r.targetId);
      if (idx < 0) {
        throw new HspFormatError('DANGLING_ROOT', `root "${r.name}" targets missing object id ${r.targetId.toString()}`);
      }
      r.target = idx;
      rootTargetSet.add(idx);
    }
    this.rootTargets = Int32Array.from(rootTargetSet);

    // Virtual root V = N with edges V -> each distinct root target.
    this.V = N;
    const M = N + 1;
    this.M = M;
    const vCount = this.rootTargets.length;
    const allSrc = new Int32Array(E + vCount);
    const allDst = new Int32Array(E + vCount);
    allSrc.set(this.edgeSrc, 0);
    allDst.set(this.edgeDst, 0);
    for (let i = 0; i < vCount; i++) {
      allSrc[E + i] = this.V;
      allDst[E + i] = this.rootTargets[i];
    }
    this.csr = buildCsr(M, allSrc, allDst);
    this.rcsr = buildCsr(M, allDst, allSrc);

    // ---- reachability from the virtual root (== root reachability) ----
    this.alive = this.reachableFrom([this.V]);

    // ---- dominators + retained weights ----
    const lt = this.#lengauerTarjan();
    this.retained = this.#computeRetained(lt.idom, lt.ord, lt.visitedCount);

    // Alive items sorted by retained desc, original id asc.
    const aliveIdx = [];
    for (let i = 0; i < N; i++) if (this.alive[i]) aliveIdx.push(i);
    aliveIdx.sort((a, b) => {
      const wb = this.retained[b];
      const wa = this.retained[a];
      if (wb > wa) return 1;
      if (wb < wa) return -1;
      return cmpBig(this.ids[a], this.ids[b]);
    });
    this.aliveOrder = Int32Array.from(aliveIdx);

    // All objects (alive + unreachable) with the same total ordering.
    const allIdx = Array.from({ length: N }, (_, i) => i);
    allIdx.sort((a, b) => {
      const wb = this.retained[b];
      const wa = this.retained[a];
      if (wb > wa) return 1;
      if (wb < wa) return -1;
      return cmpBig(this.ids[a], this.ids[b]);
    });
    this.allOrder = Int32Array.from(allIdx);

    this.aliveCount = aliveIdx.length;
    this.unreachableCount = N - aliveIdx.length;

    let totalBytes = 0n;
    let aliveBytes = 0n;
    for (let i = 0; i < N; i++) {
      totalBytes += this.bytes[i];
      if (this.alive[i]) aliveBytes += this.bytes[i];
    }
    this.totalBytes = totalBytes;
    this.aliveBytes = aliveBytes;
  }

  // Iterative DFS reachability; returns Uint8Array(M) over object+V nodes.
  reachableFrom(starts) {
    const vis = new Uint8Array(this.M);
    const stack = [];
    for (const s of starts) {
      if (s >= 0 && s < this.M && !vis[s]) {
        vis[s] = 1;
        stack.push(s);
      }
    }
    const { offset, to } = this.csr;
    while (stack.length) {
      const u = stack.pop();
      for (let k = offset[u]; k < offset[u + 1]; k++) {
        const v = to[k];
        if (!vis[v]) {
          vis[v] = 1;
          stack.push(v);
        }
      }
    }
    return vis;
  }

  rootsReaching(index) {
    const rev = this.reachableFromReverse([index]);
    const names = [];
    for (const r of this.roots) {
      if (rev[r.target]) names.push(r.name);
    }
    return names;
  }

  reachableFromReverse(starts) {
    const vis = new Uint8Array(this.M);
    const stack = [];
    for (const s of starts) {
      if (!vis[s]) {
        vis[s] = 1;
        stack.push(s);
      }
    }
    const { offset, to } = this.rcsr;
    while (stack.length) {
      const u = stack.pop();
      for (let k = offset[u]; k < offset[u + 1]; k++) {
        const v = to[k];
        if (!vis[v]) {
          vis[v] = 1;
          stack.push(v);
        }
      }
    }
    return vis;
  }

  // Lengauer-Tarjan immediate dominators on the CSR flow graph rooted at V.
  #lengauerTarjan() {
    const M = this.M;
    const { offset, to } = this.csr;
    const { offset: roff, to: rto } = this.rcsr;

    const dfn = new Int32Array(M).fill(-1);
    const ord = new Int32Array(M); // vertex at each dfn
    const parent = new Int32Array(M).fill(-1);
    const semi = new Int32Array(M); // dfn of semidominator
    const label = new Int32Array(M);
    const ancestor = new Int32Array(M).fill(-1);
    const idom = new Int32Array(M).fill(-1);
    const bucketHead = new Int32Array(M).fill(-1);
    const bucketNext = new Int32Array(M).fill(-1);

    // ---- iterative DFS (true depth-first with per-node edge cursors) ----
    let timer = 0;
    dfn[this.V] = 0;
    ord[0] = this.V;
    label[this.V] = this.V;
    semi[this.V] = 0;
    timer = 1;
    const stackV = [this.V];
    const stackK = [offset[this.V]];
    while (stackV.length) {
      const u = stackV[stackV.length - 1];
      let k = stackK[stackK.length - 1];
      if (k < offset[u + 1]) {
        stackK[stackK.length - 1] = k + 1;
        const v = to[k];
        if (dfn[v] === -1) {
          parent[v] = u;
          dfn[v] = timer;
          ord[timer] = v;
          semi[v] = timer;
          label[v] = v;
          timer++;
          stackV.push(v);
          stackK.push(offset[v]);
        }
      } else {
        stackV.pop();
        stackK.pop();
      }
    }
    const visitedCount = timer;

    // ---- union-find Eval with iterative path compression ----
    const evalVertex = (v) => {
      if (ancestor[v] === -1) return v;
      const path = [];
      let x = v;
      while (ancestor[x] !== -1) {
        path.push(x);
        x = ancestor[x];
      }
      for (let i = path.length - 1; i >= 0; i--) {
        const y = path[i];
        const a = ancestor[y];
        if (ancestor[a] !== -1) {
          if (semi[label[a]] < semi[label[y]]) label[y] = label[a];
          ancestor[y] = ancestor[a];
        }
      }
      return label[v];
    };

    // ---- process vertices in reverse DFS order ----
    for (let i = visitedCount - 1; i >= 1; i--) {
      const w = ord[i];

      for (let k = roff[w]; k < roff[w + 1]; k++) {
        const v = rto[k];
        if (dfn[v] === -1) continue; // predecessor outside the flow graph
        const u = evalVertex(v);
        if (semi[u] < semi[w]) semi[w] = semi[u];
      }

      const sd = ord[semi[w]];
      bucketNext[w] = bucketHead[sd];
      bucketHead[sd] = w;

      // Link(parent[w], w): UF tree edge.
      ancestor[w] = parent[w];

      const p = parent[w];
      let b = bucketHead[p];
      while (b !== -1) {
        const nextB = bucketNext[b];
        const u = evalVertex(b);
        idom[b] = semi[u] < semi[b] ? u : p;
        b = nextB;
      }
      bucketHead[p] = -1;
    }

    // ---- finalize immediate dominators in DFS order ----
    for (let i = 1; i < visitedCount; i++) {
      const w = ord[i];
      if (idom[w] !== ord[semi[w]]) {
        idom[w] = idom[idom[w]];
      }
    }
    idom[this.V] = -1;
    return { idom, ord, visitedCount };
  }

  // Dominator-subtree byte weights accumulated in reverse DFS order.
  // Default storage is BigUint64Array (compact); the astronomic u64-sum
  // overflow case falls back to an exact BigInt array.
  #computeRetained(idom, ord, visitedCount) {
    const N = this.N;
    const retained = new BigUint64Array(N);
    for (let i = 0; i < N; i++) retained[i] = this.bytes[i];

    let overflow = false;
    try {
      for (let i = visitedCount - 1; i >= 0; i--) {
        const w = ord[i];
        if (w === this.V || w >= N) continue;
        const p = idom[w];
        if (p !== -1 && p < N) retained[p] = retained[p] + retained[w];
      }
    } catch (err) {
      if (!(err instanceof RangeError)) throw err;
      overflow = true;
    }

    if (!overflow) {
      for (let i = 0; i < N; i++) if (!this.alive[i]) retained[i] = 0n;
      return retained;
    }

    const big = new Array(N);
    for (let i = 0; i < N; i++) big[i] = this.bytes[i];
    for (let i = visitedCount - 1; i >= 0; i--) {
      const w = ord[i];
      if (w === this.V || w >= N) continue;
      const p = idom[w];
      if (p !== -1 && p < N) big[p] += big[w];
    }
    for (let i = 0; i < N; i++) if (!this.alive[i]) big[i] = 0n;
    return big;
  }

  indexOfIdBig(id) {
    const key = typeof id === 'bigint' ? id : BigInt(id);
    let lo = 0;
    let hi = this.N - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const idx = this.idSorted[mid];
      const cmp = cmpBig(this.ids[idx], key);
      if (cmp === 0) return idx;
      if (cmp < 0) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }

  findIndexById(id) {
    return this.indexOfIdBig(id);
  }

  view(index) {
    return {
      index,
      id: this.ids[index],
      bytes: this.bytes[index],
      alive: this.alive[index] === 1,
      retained_bytes: this.retained[index],
    };
  }

  rootByName(name) {
    return this.roots.find((r) => r.name === name) ?? null;
  }

  rootIndexByName(name) {
    return this.roots.findIndex((r) => r.name === name);
  }

  // Build a standalone HSPK package containing exactly the objects/edges
  // reachable from one root (cycle-safe closure, original ids preserved).
  // Writes directly from the compact typed arrays so a 100k-object root
  // export does not materialize hundreds of thousands of BigInt records.
  // The framing is byte-identical to encodePackage() on the same subset.
  exportSubpackage(rootPos) {
    const root = this.roots[rootPos];
    if (!root) return null;
    const vis = this.reachableFrom([root.target]);
    const N = this.N;
    const E = this.E;

    const nameBuf = Buffer.from(root.name, 'utf8');
    const typeBuf = Buffer.from(root.type, 'utf8');
    const rootPayload = new Writer();
    rootPayload.varint(1);
    rootPayload.varint(nameBuf.length).push(nameBuf);
    rootPayload.varint(typeBuf.length).push(typeBuf);
    rootPayload.varint(this.ids[root.target]);

    let objectCount = 0;
    for (let i = 0; i < N; i++) if (vis[i]) objectCount++;
    const objectPayload = new Writer();
    objectPayload.varint(objectCount);
    for (let i = 0; i < N; i++) {
      if (vis[i]) objectPayload.varint(this.ids[i]).varint(this.bytes[i]);
    }

    let edgeCount = 0;
    for (let i = 0; i < E; i++) {
      if (vis[this.edgeSrc[i]] && vis[this.edgeDst[i]]) edgeCount++;
    }
    const edgePayload = new Writer();
    edgePayload.varint(edgeCount);
    for (let i = 0; i < E; i++) {
      const s = this.edgeSrc[i];
      const t = this.edgeDst[i];
      if (vis[s] && vis[t]) edgePayload.varint(this.ids[s]).varint(this.ids[t]);
    }

    const body = Buffer.concat([
      section(SECTION_ROOTS, rootPayload.buffer()),
      section(SECTION_OBJECTS, objectPayload.buffer()),
      section(SECTION_EDGES, edgePayload.buffer()),
    ]);
    return wrapPackage(body); // uncompressed, deterministic
  }

  summary() {
    return {
      objects: this.N,
      edges: this.E,
      roots: this.roots.length,
      alive_objects: this.aliveCount,
      unreachable_objects: this.unreachableCount,
      total_bytes: this.totalBytes,
      alive_bytes: this.aliveBytes,
    };
  }
}

// Re-exported for callers that only want the u64 max constant.
export { MAX_U64 };

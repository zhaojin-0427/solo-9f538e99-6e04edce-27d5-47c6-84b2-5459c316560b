// Memory-efficient package load path for the running service.
//
// Unlike decodePackage (which returns plain BigInt record objects for tools
// and tests), this parser fills BigUint64Array / Int32Array storage directly
// and hands a compact descriptor to SnapshotGraph. For a 150k-object package
// this keeps the service comfortably inside the 96 MiB resident budget.

import {
  parseContainer,
  extractSections,
  Reader,
  HspFormatError,
  SECTION_ROOTS,
  SECTION_OBJECTS,
  SECTION_EDGES,
  DEFAULT_LIMITS,
} from './format.js';
import { SnapshotGraph } from './graph.js';

export async function loadGraphFromPackage(buf, options = {}) {
  const { body, limits } = await parseContainer(buf, options);
  const payloads = extractSections(body);

  // ---- roots (few records; strings and u64 targets are unavoidable) ----
  const rr = new Reader(payloads.get(SECTION_ROOTS), 'roots section');
  const rootCount = rr.varNum(limits.maxRoots);
  if (rootCount === 0) {
    throw new HspFormatError('EMPTY_ROOTS', 'package must contain at least one root');
  }
  const roots = [];
  const rootNames = new Set();
  for (let i = 0; i < rootCount; i++) {
    const nameLen = rr.varNum(limits.maxRootNameBytes);
    if (nameLen === 0) throw new HspFormatError('EMPTY_ROOT_NAME', `root #${i + 1} has an empty name`);
    const name = rr.utf8(nameLen, `root #${i + 1} name`);
    if (name.length === 0) throw new HspFormatError('EMPTY_ROOT_NAME', `root #${i + 1} name is empty`);
    const typeLen = rr.varNum(limits.maxRootTypeBytes);
    if (typeLen === 0) throw new HspFormatError('EMPTY_ROOT_TYPE', `root "${name}" has an empty type`);
    const type = rr.utf8(typeLen, `root "${name}" type`);
    const targetId = rr.varBig();
    if (targetId === 0n) throw new HspFormatError('BAD_ROOT_TARGET', `root "${name}" target id must be positive`);
    if (rootNames.has(name)) {
      throw new HspFormatError('DUPLICATE_ROOT_NAME', `duplicate root name "${name}"`);
    }
    rootNames.add(name);
    roots.push({ name, type, targetId });
  }
  if (rr.remaining !== 0) {
    throw new HspFormatError('TRAILING_BYTES', `roots section has ${rr.remaining} trailing byte(s)`);
  }

  // ---- objects -> compact u64 arrays ----
  const or = new Reader(payloads.get(SECTION_OBJECTS), 'objects section');
  const objectCount = or.varNum(limits.maxObjects);
  const ids = new BigUint64Array(objectCount);
  const sizes = new BigUint64Array(objectCount);
  for (let i = 0; i < objectCount; i++) {
    const id = or.varBig();
    if (id === 0n) throw new HspFormatError('BAD_ID', `object #${i + 1} id must be a positive integer`);
    ids[i] = id;
    sizes[i] = or.varBig();
  }
  if (or.remaining !== 0) {
    throw new HspFormatError('TRAILING_BYTES', `objects section has ${or.remaining} trailing byte(s)`);
  }

  // ---- edges -> compact u64 id arrays (resolved to dense indices later) ----
  const er = new Reader(payloads.get(SECTION_EDGES), 'edges section');
  const edgeCount = er.varNum(limits.maxEdges);
  const edgeIdSrc = new BigUint64Array(edgeCount);
  const edgeIdDst = new BigUint64Array(edgeCount);
  for (let i = 0; i < edgeCount; i++) {
    edgeIdSrc[i] = er.varBig();
    edgeIdDst[i] = er.varBig();
  }
  if (er.remaining !== 0) {
    throw new HspFormatError('TRAILING_BYTES', `edges section has ${er.remaining} trailing byte(s)`);
  }

  return new SnapshotGraph({ roots, ids, sizes, edgeIdSrc, edgeIdDst });
}

export { DEFAULT_LIMITS };

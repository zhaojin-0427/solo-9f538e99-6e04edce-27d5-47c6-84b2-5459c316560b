// HTTP API for the heap snapshot service.
//
// Canonical routes (also mounted under /v1 and without /api):
//   GET    /health
//   GET    /                       service catalog
//   GET    /api/snapshots                        list loaded snapshots
//   PUT    /api/snapshots/{name}                 load / overwrite (raw HSPK body)
//   POST   /api/snapshots/{name}                 alias of PUT
//   PUT    /api/snapshots?name={name}            load / overwrite (query name)
//   GET    /api/snapshots/{name}                 detail + volume occupancy
//   DELETE /api/snapshots/{name}                 delete snapshot
//   GET    /api/snapshots/{name}/export          download original package
//   GET    /api/snapshots/{name}/export?root=R   export root reachable subpackage
//   GET    /api/snapshots/{name}/roots           list roots
//   GET    /api/snapshots/{name}/objects         NDJSON stream of alive items
//                                              (?format=json for one JSON array;
//                                               ?include_unreachable=1 for all)
//   GET    /api/snapshots/{name}/objects/{id}    single object query

import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { SnapshotStore, StoreError, DEFAULT_VOLUME_LIMIT } from './hsp/store.js';
import { DEFAULT_LIMITS } from './hsp/format.js';
import { stringifyJson, ndjsonLine, jsonInt } from './hsp/jsonutil.js';

const DEFAULT_MAX_REQUEST_BYTES = 8 * 1024 * 1024; // 8 MiB upload cap

function makeLogger() {
  return {
    info: (...a) => console.log(new Date().toISOString(), '[info]', ...a),
    warn: (...a) => console.warn(new Date().toISOString(), '[warn]', ...a),
    error: (...a) => console.error(new Date().toISOString(), '[error]', ...a),
  };
}

function sendJson(res, status, obj, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = stringifyJson(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, status, code, reason, extra = {}) {
  sendJson(res, status, {
    ok: false,
    code,
    reason,
    error: { code, message: reason },
    ...extra,
  });
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      // Stop consuming the request body; the caller sends the error response
      // and tears the socket down after the response has been flushed.
      try { req.pause(); } catch { /* noop */ }
      reject(err);
    };
    req.on('data', (chunk) => {
      length += chunk.length;
      if (length > maxBytes) {
        fail(new StoreError('PACKAGE_TOO_LARGE', `request body exceeds the ${maxBytes}-byte upload limit`, 422));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, length));
    });
    req.on('error', (err) => fail(err instanceof StoreError ? err : new StoreError('READ_FAILED', err.message, 400)));
  });
}

function decodeSegment(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new StoreError('BAD_PARAM', `invalid percent-encoding in path segment: ${s}`, 422);
  }
}

function objectLine(graph, index) {
  const v = graph.view(index);
  return {
    id: jsonInt(v.id),
    bytes: jsonInt(v.bytes),
    alive: v.alive,
    retained_bytes: jsonInt(v.retained_bytes),
  };
}

function publicSnapshotInfo(entry, store) {
  const s = entry.graph.summary();
  return {
    ok: true,
    name: entry.name,
    bytes: entry.raw.length,
    package_bytes: entry.raw.length,
    loaded_at: new Date(entry.loadedAt).toISOString(),
    ...s,
    total_bytes: jsonInt(s.total_bytes),
    alive_bytes: jsonInt(s.alive_bytes),
    volume: store.volumeInfo(),
  };
}

function rootInfo(graph, r, withCount = false) {
  const info = { name: r.name, type: r.type, target_id: jsonInt(graph.ids[r.target]) };
  if (withCount) {
    const vis = graph.reachableFrom([r.target]);
    let count = 0;
    for (let i = 0; i < graph.N; i++) if (vis[i]) count++;
    info.reachable_objects = count;
  }
  return info;
}

export function createServer(store, options = {}) {
  const logger = options.logger ?? makeLogger();
  const maxRequestBytes = options.maxRequestBytes ?? Number(process.env.HSP_MAX_UPLOAD_BYTES || DEFAULT_MAX_REQUEST_BYTES);
  const pid = process.pid;
  const startedAt = Date.now();

  const server = http.createServer((req, res) => {
    // Safety nets: never let a request kill the process.
    req.on('error', () => { try { req.destroy(); } catch { /* noop */ } });
    res.on('error', () => { try { res.destroy(); } catch { /* noop */ } });

    handle(req, res).catch((err) => {
      const status = err instanceof StoreError ? err.status : 500;
      if (status < 500) {
        logger.warn?.(`${req.method} ${req.url} -> ${status} ${err.code ?? 'ERROR'}: ${err.message}`);
      } else {
        logger.error?.('request handler error:', err && err.stack ? err.stack : err);
      }
      if (!res.headersSent) {
        sendError(res, status, err.code ?? 'INTERNAL', err.message ?? 'internal error');
        if (err.code === 'PACKAGE_TOO_LARGE' || err.code === 'READ_FAILED') {
          // The request body was paused mid-upload; close after the error flush.
          res.on('finish', () => { try { req.destroy(); } catch { /* noop */ } });
        }
      } else {
        try { res.destroy(); } catch { /* noop */ }
      }
    });
  });

  server.on('clientError', (err, socket) => {
    logger.warn?.(`client error: ${err.code ?? err.message}`);
    try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* noop */ }
  });

  async function handle(req, res) {
    const method = req.method.toUpperCase();
    const url = new URL(req.url, 'http://hsp.local');
    const rawPath = url.pathname;

    // ---- health (any prefix) ----
    if (rawPath === '/health' || rawPath === '/api/health' || rawPath === '/v1/health') {
      const mu = process.memoryUsage();
      return sendJson(res, 200, {
        ok: true,
        service: 'heap-snapshot',
        format: 'HSPK/1',
        pid,
        node: process.version,
        uptime_s: Math.round((Date.now() - startedAt) / 1000),
        snapshots: store.entries.size,
        volume: store.volumeInfo(),
        memory: {
          rss_bytes: mu.rss,
          heap_used_bytes: mu.heapUsed,
          heap_total_bytes: mu.heapTotal,
          external_bytes: mu.external,
          array_buffers_bytes: mu.arrayBuffers,
        },
      });
    }

    // ---- catalog ----
    if (rawPath === '/' || rawPath === '/api' || rawPath === '/api/' ) {
      return sendJson(res, 200, {
        ok: true,
        service: 'heap-snapshot',
        name: 'heap-snapshot-service',
        version: '1.0.0',
        pid,
        endpoints: [
          'GET /health',
          'GET /api/snapshots',
          'PUT /api/snapshots/{name}',
          'GET /api/snapshots/{name}',
          'DELETE /api/snapshots/{name}',
          'GET /api/snapshots/{name}/export[?root=NAME]',
          'GET /api/snapshots/{name}/roots',
          'GET /api/snapshots/{name}/objects[?format=json&include_unreachable=1]',
          'GET /api/snapshots/{name}/objects/{id}',
        ],
        format_spec: 'docs/FORMAT.md',
      });
    }

    // ---- normalize optional API prefix ----
    let p = rawPath;
    for (const pre of ['/api/v1', '/v1', '/api']) {
      if (p === pre || p.startsWith(pre + '/')) {
        p = p.slice(pre.length) || '/';
        break;
      }
    }
    const seg = p.split('/').filter((s) => s.length > 0);

    if (seg[0] !== 'snapshots') {
      return sendError(res, 404, 'NOT_FOUND', `no route for ${method} ${rawPath}`);
    }

    // ---- collection: /snapshots ----
    if (seg.length === 1) {
      if (method === 'GET') {
        return sendJson(res, 200, { ok: true, snapshots: store.list(), volume: store.volumeInfo() });
      }
      if (method === 'PUT' || method === 'POST') {
        const name = url.searchParams.get('name');
        if (!name) return sendError(res, 422, 'EMPTY_NAME', 'snapshot name is required (path segment or ?name=)');
        const raw = await readRequestBody(req, maxRequestBytes);
        const result = await store.put(name, raw);
        return sendJson(res, 200, {
          ok: true,
          replaced: result.replaced,
          ...publicSnapshotInfo(result.entry, store),
        });
      }
      res.setHeader('allow', 'GET, PUT, POST');
      return sendError(res, 405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed on /api/snapshots`);
    }

    const name = decodeSegment(seg[1]);
    const entry = store.get(name);

    // ---- /snapshots/:name ----
    if (seg.length === 2) {
      if (method === 'GET') {
        if (!entry) return sendError(res, 404, 'SNAPSHOT_NOT_FOUND', `no snapshot named "${name}"`);
        return sendJson(res, 200, publicSnapshotInfo(entry, store));
      }
      if (method === 'PUT' || method === 'POST') {
        const raw = await readRequestBody(req, maxRequestBytes);
        const result = await store.put(name, raw);
        return sendJson(res, 200, {
          ok: true,
          replaced: result.replaced,
          ...publicSnapshotInfo(result.entry, store),
        });
      }
      if (method === 'DELETE') {
        const deleted = await store.delete(name);
        if (!deleted) return sendError(res, 404, 'SNAPSHOT_NOT_FOUND', `no snapshot named "${name}"`);
        return sendJson(res, 200, { ok: true, name, deleted: true, volume: store.volumeInfo() });
      }
      res.setHeader('allow', 'GET, PUT, POST, DELETE');
      return sendError(res, 405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed on /api/snapshots/{name}`);
    }

    // All deeper routes require an existing snapshot (unknown name -> 404).
    if (!entry) {
      return sendError(res, 404, 'SNAPSHOT_NOT_FOUND', `no snapshot named "${name}"`);
    }
    const graph = entry.graph;

    // ---- /snapshots/:name/roots ----
    if (seg.length === 3 && seg[2] === 'roots' && method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        name,
        roots: graph.roots.map((r) => rootInfo(graph, r, true)),
      });
    }

    // ---- /snapshots/:name/export[?root=R] ----
    if (seg.length === 3 && seg[2] === 'export' && method === 'GET') {
      return handleExport(res, url, name, entry, graph, logger);
    }
    // Path-style root selection:
    //   /snapshots/:name/roots/{rootName}
    //   /snapshots/:name/roots/{rootName}/export
    if (seg.length === 4 && seg[2] === 'roots') {
      const rootName = decodeSegment(seg[3]);
      if (method !== 'GET') return sendError(res, 405, 'METHOD_NOT_ALLOWED', 'use GET');
      return exportRoot(res, name, graph, rootName, logger);
    }
    if (seg.length === 5 && seg[2] === 'roots' && seg[4] === 'export') {
      const rootName = decodeSegment(seg[3]);
      if (method !== 'GET') return sendError(res, 405, 'METHOD_NOT_ALLOWED', 'use GET');
      return exportRoot(res, name, graph, rootName, logger);
    }

    // ---- /snapshots/:name/objects ----
    if (seg.length === 3 && seg[2] === 'objects') {
      if (method !== 'GET') {
        res.setHeader('allow', 'GET');
        return sendError(res, 405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`);
      }
      return handleObjectList(req, res, url, graph, name);
    }

    // ---- /snapshots/:name/objects/{id} ----
    if (seg.length === 4 && seg[2] === 'objects') {
      if (method !== 'GET') {
        res.setHeader('allow', 'GET');
        return sendError(res, 405, 'METHOD_NOT_ALLOWED', `method ${method} not allowed`);
      }
      const idText = decodeSegment(seg[3]);
      if (!/^\d+$/.test(idText)) {
        return sendError(res, 422, 'BAD_PARAM', `object id must be a positive decimal integer, got "${idText}"`);
      }
      if (idText === '0') {
        return sendError(res, 422, 'BAD_PARAM', 'object id must be a positive integer (>= 1)');
      }
      let idBig;
      try { idBig = BigInt(idText); } catch {
        return sendError(res, 422, 'BAD_PARAM', `invalid object id "${idText}"`);
      }
      const idx = graph.findIndexById(idBig);
      if (idx === -1) {
        return sendError(res, 404, 'OBJECT_NOT_FOUND', `snapshot "${name}" has no object with id ${idText}`);
      }
      const v = graph.view(idx);
      const rootsReaching = graph.rootsReaching(idx);
      return sendJson(res, 200, {
        ok: true,
        name,
        object: {
          id: jsonInt(v.id),
          bytes: jsonInt(v.bytes),
          alive: v.alive,
          retained_bytes: jsonInt(v.retained_bytes),
          roots: rootsReaching,
        },
      });
    }

    return sendError(res, 404, 'NOT_FOUND', `no route for ${method} ${rawPath}`);
  }

  async function handleExport(res, url, name, entry, graph, logger) {
    const rootParam = url.searchParams.get('root');
    if (rootParam === null) {
      return sendPackage(res, name, `${name}.hsp`, entry.raw, 'application/vnd.hspk+package');
    }
    if (rootParam.length === 0) {
      return sendError(res, 422, 'EMPTY_ROOT_NAME', 'root selector must not be empty');
    }
    return exportRoot(res, name, graph, rootParam, logger);
  }

  function exportRoot(res, name, graph, rootName, logger) {
    const pos = graph.rootIndexByName(rootName);
    if (pos === -1) {
      return sendError(res, 422, 'UNKNOWN_ROOT', `snapshot "${name}" has no root named "${rootName}"`, {
        available_roots: graph.roots.map((r) => r.name),
      });
    }
    let sub;
    try {
      sub = graph.exportSubpackage(pos);
    } catch (err) {
      logger.error?.(`root export failed: ${err.stack}`);
      return sendError(res, 500, 'EXPORT_FAILED', err.message);
    }
    const safeRoot = rootName.replace(/[^\w.\-]+/g, '_').slice(0, 64) || 'root';
    return sendPackage(res, name, `${name}__root-${safeRoot}.hsp`, sub, 'application/vnd.hspk+package', rootName);
  }

  function sendPackage(res, name, downloadName, buf, contentType, rootName) {
    if (res.writableEnded || res.destroyed) return;
    const encodedStar = encodeURIComponent(downloadName);
    res.writeHead(200, {
      'content-type': contentType,
      'content-length': buf.length,
      'content-disposition': `attachment; filename="snapshot.hsp"; filename*=UTF-8''${encodedStar}`,
      'x-snapshot-name': encodeURIComponent(name),
      ...(rootName ? { 'x-root-name': encodeURIComponent(rootName) } : {}),
      'cache-control': 'no-store',
    });
    res.end(buf);
  }

  async function handleObjectList(req, res, url, graph, name) {
    const format = (url.searchParams.get('format') || 'ndjson').toLowerCase();
    const includeAll = ['1', 'true', 'yes', 'on'].includes((url.searchParams.get('include_unreachable') || '0').toLowerCase());
    const order = includeAll ? graph.allOrder : graph.aliveOrder;

    if (format === 'json') {
      // Stream the JSON array with backpressure instead of materializing
      // 100k+ response objects in the process heap.
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.write(`{"ok":true,"name":${JSON.stringify(name)},"scope":${JSON.stringify(includeAll ? 'all' : 'alive')},"count":${order.length},"sort":"retained_bytes desc, id asc","objects":[`);
      let cursor = 0;
      const pumpJson = async () => {
        let first = true;
        while (cursor < order.length) {
          if (res.destroyed || req.destroyed) return;
          const chunk = (first ? '' : ',') + stringifyJson(objectLine(graph, order[cursor++]));
          first = false;
          if (!res.write(chunk)) {
            await new Promise((resolve) => {
              const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
              res.once('drain', done);
              res.once('close', done);
            });
          }
        }
        if (!res.writableEnded && !res.destroyed) res.end(']}');
      };
      pumpJson().catch((err) => {
        logger.warn?.(`json stream aborted for ${name}: ${err.message}`);
        try { res.destroy(); } catch { /* noop */ }
      });
      return;
    }
    if (format !== 'ndjson' && format !== 'stream') {
      return sendError(res, 422, 'BAD_PARAM', `unsupported format "${format}": use ndjson or json`);
    }

    // Streaming NDJSON. The graph version is pinned in this closure for the
    // lifetime of the connection: concurrent overwrite/delete/upload cannot
    // change what this stream emits. Backpressure is honored via drain/close.
    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-stream-count': String(order.length),
    });

    let cursor = 0;
    const pump = async () => {
      while (cursor < order.length) {
        if (res.destroyed || req.destroyed) return;
        const idx = order[cursor++];
        const line = ndjsonLine(objectLine(graph, idx));
        const ok = res.write(line);
        if (!ok) {
          await new Promise((resolve) => {
            const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
            res.once('drain', done);
            res.once('close', done);
          });
        }
      }
      if (!res.writableEnded && !res.destroyed) res.end();
    };
    pump().catch((err) => {
      logger.warn?.(`stream aborted for ${name}: ${err.message}`);
      try { res.destroy(); } catch { /* noop */ }
    });
  }

  return server;
}

async function main() {
  const logger = makeLogger();
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '0.0.0.0';
  const dataDir = process.env.HSP_DATA_DIR || path.resolve(process.cwd(), 'data');
  const volumeLimitBytes = Number(process.env.HSP_VOLUME_LIMIT_BYTES || DEFAULT_VOLUME_LIMIT);
  const maxDecompressedBytes = Number(process.env.HSP_MAX_DECOMPRESSED_BYTES || DEFAULT_LIMITS.maxDecompressedBytes);

  const store = new SnapshotStore({
    dataDir,
    volumeLimitBytes,
    decodeLimits: { maxDecompressedBytes },
    logger,
  });
  await store.init();

  const server = createServer(store, { logger });
  server.listen(port, host, () => {
    logger.info(`heap-snapshot service listening on http://${host}:${port} (data=${dataDir}, volume=${volumeLimitBytes}B, pid=${process.pid})`);
  });

  const shutdown = (sig) => {
    logger.info(`received ${sig}, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    console.error('fatal:', err);
    process.exit(1);
  });
}

import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from 'node:zlib';
import { fitRequestImages, ImageLimitError } from './images.mjs';

export const version = '1.3.5';
const modelPaths = new Set(['/v1/responses', '/v1/responses/compact', '/v1/chat/completions']);
const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const maxBodyBytes = 512 * 1024 * 1024;

function headersForForwarding(source) {
  const headers = new Headers(source);
  for (const name of (headers.get('connection') ?? '').split(',')) {
    if (name.trim()) headers.delete(name.trim());
  }
  for (const name of hopHeaders) headers.delete(name);
  headers.delete('host');
  headers.delete('content-length');
  return headers;
}

function decodeBody(bytes, encoding) {
  const decompress = {
    gzip: gunzipSync, deflate: inflateSync, br: brotliDecompressSync, zstd: zstdDecompressSync,
  }[encoding];
  if (!encoding || encoding === 'identity') return bytes;
  if (!decompress) throw new Error('Unsupported request encoding.');
  return decompress(bytes, { maxOutputLength: maxBodyBytes });
}

function failure(status, code, message) {
  return Response.json({ error: { type: 'invalid_request_error', code, message } }, { status });
}

export function startTransport({ port = 0, upstream, options = {}, providerId } = {}) {
  if (typeof upstream !== 'string' || !upstream.trim()) {
    throw new Error('An upstream provider origin is required.');
  }
  const target = new URL(upstream);
  if (target.hostname === '127.0.0.1' && Number(target.port || (target.protocol === 'https:' ? 443 : 80)) === port) {
    throw new Error('The image transport cannot forward to itself.');
  }
  if (target.username || target.password || target.search || target.hash || target.pathname !== '/' ||
      !(target.protocol === 'https:' || (target.protocol === 'http:' && target.hostname === '127.0.0.1'))) {
    throw new Error('Image transport needs one HTTPS upstream origin.');
  }
  const compress = options.enabled !== false && (options.scope !== 'selected' ||
    (Array.isArray(options.providers) && options.providers.includes(providerId)));
  const counters = { requests: 0, fittedImages: 0, savedBytes: 0, rejected: 0, upstreamErrors: 0 };
  return Bun.serve({
    hostname: '127.0.0.1', port, idleTimeout: 255, maxRequestBodySize: maxBodyBytes,
    async fetch(request) {
      const incoming = new URL(request.url);
      if (incoming.pathname === '/healthz' && request.method === 'GET') {
        return Response.json({ service: 'codex-session-image-limit', version, pid: process.pid, providerId, upstream: target.origin, ...counters },
          { headers: { 'cache-control': 'no-store' } });
      }
      if (!incoming.pathname.startsWith('/v1/') || !['GET', 'POST', 'DELETE'].includes(request.method)) {
        return failure(404, 'route_not_found', 'Unsupported API route.');
      }
      if (!request.headers.has('authorization') && !request.headers.has('x-api-key')) {
        return failure(401, 'missing_authorization', 'An upstream API credential is required.');
      }
      const headers = headersForForwarding(request.headers);
      headers.set('accept-encoding', 'identity');
      let body;
      if (request.method === 'POST') {
        body = new Uint8Array(await request.arrayBuffer());
        if (compress && modelPaths.has(incoming.pathname.replace(/\/$/, ''))) {
          let parsed;
          try {
            body = decodeBody(body, headers.get('content-encoding'));
            parsed = JSON.parse(new TextDecoder().decode(body));
            headers.delete('content-encoding');
          } catch {
            return failure(400, 'invalid_json', 'The image transport could not read this JSON request.');
          }
          try {
            const result = await fitRequestImages(parsed, { options, signal: request.signal, useCache: true, strict: true });
            if (result.changed) body = JSON.stringify(parsed);
            counters.requests++;
            counters.fittedImages += result.changed;
            counters.savedBytes += result.saved;
          } catch (error) {
            counters.rejected++;
            if (error instanceof ImageLimitError) return failure(422, 'image_limit_unresolved', error.message);
            return failure(499, 'request_cancelled', 'The request was cancelled while preparing its images.');
          }
        }
      }
      const destination = new URL(incoming.pathname + incoming.search, target);
      try {
        const response = await fetch(destination, {
          method: request.method, headers, body, signal: request.signal, redirect: 'error',
        });
        if (response.status >= 400) counters.upstreamErrors++;
        const responseHeaders = headersForForwarding(response.headers);
        // fetch decodes supported content encodings before exposing the body.
        responseHeaders.delete('content-encoding');
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers: responseHeaders });
      } catch {
        counters.upstreamErrors++;
        return failure(502, 'upstream_connection_failed', 'The image transport could not complete its upstream connection.');
      }
    },
    error() {
      return failure(500, 'image_transport_failed', 'The image transport could not complete this request.');
    },
  });
}

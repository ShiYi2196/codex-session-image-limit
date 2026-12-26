import { fitRequestImages } from './images.mjs';

export { byteLimit } from './images.mjs';

export async function onRequest(body, ctx) {
  if (ctx.protocol !== 'responses' || ctx.agent !== 'codex' || !Array.isArray(body?.input)) return;
  const result = await fitRequestImages(body, {
    signal: ctx.signal,
    useCache: ctx.origin === 'local' || ctx.origin === 'magpie-key',
  });
  ctx.report?.(result.skipped ? 'invalid' : result.changed ? 'ready' : 'empty');
  if (result.changed) return body;
}

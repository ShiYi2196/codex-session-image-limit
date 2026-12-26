import { fitRequestImages } from './images.mjs';
import { prepared } from './image-parts.js';

export { byteLimit } from './images.mjs';

export async function onRequest(body, ctx) {
  if (ctx.protocol !== 'responses' || ctx.agent !== 'codex' || !Array.isArray(body?.input)) return;
  const options = ctx.options ?? {};
  if (options.enabled === false || Object.hasOwn(body, prepared)) return;
  const selected = options.scope === 'selected';
  if (selected && (!Array.isArray(options.providers) || !options.providers.length)) return;
  const entries = selected ? [] : undefined;
  const result = await fitRequestImages(body, {
    options,
    prepared: entries,
    signal: ctx.signal,
    useCache: ctx.origin === 'local' || ctx.origin === 'magpie-key',
  });
  ctx.report?.(result.skipped ? 'invalid' : result.changed ? 'ready' : 'empty');
  if (!result.changed) return;
  if (selected) body[prepared] = entries;
  return body;
}

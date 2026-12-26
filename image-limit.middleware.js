import { imageFields, prepared } from './image-parts.js';

// Bun can encode images before routing. The synchronous middleware knows
// which provider was chosen on each attempt, including group retries.
export function onRequest(body, ctx) {
  if (!body || !Object.hasOwn(body, prepared)) return;
  const entries = body[prepared];
  const clean = { ...body };
  delete clean[prepared];
  if (ctx.agent !== 'codex' || ctx.protocol !== 'responses' || !Array.isArray(entries)) return clean;
  const replacements = new Map();
  let index = 0;
  for (const [part, key] of imageFields(clean)) {
    const replacement = entries[index++];
    if (typeof replacement === 'string' && /^data:image\/(webp|jpeg);base64,/.test(replacement)) {
      replacements.set(part[key], replacement);
    }
  }
  ctx.state.replacements = replacements;
  return clean;
}

export function onProvider(body, ctx) {
  const replacements = ctx.state?.replacements;
  const config = ctx.options ?? {};
  if (!replacements?.size || config.enabled === false || config.scope !== 'selected' ||
      !Array.isArray(config.providers) || !config.providers.includes(ctx.provider?.id)) return;
  let changed = false;
  for (const [part, key] of imageFields(body)) {
    const replacement = replacements.get(part[key]);
    if (replacement) {
      part[key] = replacement;
      changed = true;
    }
  }
  if (changed) return body;
}

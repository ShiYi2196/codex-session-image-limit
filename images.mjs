import { createHash } from 'node:crypto';
import { imageFields } from './image-parts.js';

export const byteLimit = 1024 * 1024;

const maxSourceBytes = 32 * byteLimit;
const maxPixels = 32 * 1024 * 1024;
const dataHeader = /^data:image\/([a-z0-9.+-]+);base64,/i;
const recent = new Map();

function remember(key, result) {
  if (recent.has(key)) return;
  if (recent.size >= 8) {
    const oldest = recent.keys().next().value;
    clearTimeout(recent.get(oldest).timer);
    recent.delete(oldest);
  }
  const timer = setTimeout(() => recent.delete(key), 5 * 60_000);
  timer.unref();
  recent.set(key, { result, timer });
}

function rasterInfo(bytes, format) {
  if (format === 'jpeg') return { alpha: false };
  if (format === 'png') {
    let alpha = bytes[25] === 4 || bytes[25] === 6;
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const size = bytes.readUInt32BE(offset);
      const tag = bytes.toString('ascii', offset + 4, offset + 8);
      if (offset + 12 + size > bytes.length || tag === 'acTL') return;
      if (tag === 'tRNS') alpha = true;
      if (tag === 'IDAT') return { alpha };
      offset += 12 + size;
    }
    return;
  }
  if (format === 'webp' && bytes.length >= 21) {
    const chunk = bytes.toString('ascii', 12, 16);
    if (chunk === 'VP8X') return (bytes[20] & 2) ? undefined : { alpha: Boolean(bytes[20] & 16) };
    if (chunk === 'VP8L') return { alpha: bytes.length >= 25 && Boolean(bytes[24] & 16) };
    if (chunk === 'VP8 ') return { alpha: false };
  }
}

export function imageOptions(options = {}) {
  const size = options.limitKiB;
  return {
    limit: Number.isInteger(size) && size >= 64 && size <= 32768 ? size * 1024 : byteLimit,
    strategy: options.strategy === 'quality' ? 'quality' : 'resolution',
  };
}

async function fitImage(bytes, signal, limit, strategy) {
  const makeImage = () => new Bun.Image(bytes, { maxPixels, autoOrient: true });
  const { width, height, format } = await makeImage().metadata();
  if (!width || !height || width * height > maxPixels) return;
  const info = rasterInfo(bytes, format);
  if (!info || signal?.aborted) return;
  const replacement = (encoded, mime) => ({ url: `data:${mime};base64,${encoded.toString('base64')}`, saved: bytes.length - encoded.length });
  const lossless = await makeImage().webp({ lossless: true }).buffer();
  if (lossless.length <= limit) return replacement(lossless, 'image/webp');
  const mime = info.alpha ? 'image/webp' : 'image/jpeg';
  const originalEdge = Math.max(width, height);
  let edge = originalEdge;
  // Quality mode prefers reducing the dimensions over adding artifacts.
  const fullSizeQualities = strategy === 'quality' ? [96] : [96, 90, 84, 76];
  const smaller = strategy === 'quality' ? [95, 94, 93, 92] : [90, 86, 82, 78];
  for (const [attempt, quality] of [...fullSizeQualities, ...smaller].entries()) {
    if (signal?.aborted) return;
    const pipeline = makeImage();
    if (edge < originalEdge) pipeline.resize(edge, edge, { fit: 'inside', withoutEnlargement: true });
    const encoded = await (info.alpha ? pipeline.webp({ quality }) : pipeline.jpeg({ quality })).buffer();
    if (encoded.length <= limit) return replacement(encoded, mime);
    if (attempt >= fullSizeQualities.length - 1) {
      edge = Math.max(1, Math.floor(edge * Math.min(0.85, 0.9 * Math.sqrt(limit / encoded.length))));
    }
  }
}


export class ImageLimitError extends Error {
  constructor(limit) {
    super('An inline image could not be fitted to ' + limit / 1024 + ' KiB. Use a static PNG, JPEG or WebP up to 32 MiB and 33,554,432 pixels.');
    this.name = 'ImageLimitError';
  }
}

export async function fitRequestImages(body, { signal, useCache = false, strict = false, options, prepared } = {}) {
  const { limit, strategy } = imageOptions(options);
  if (!Array.isArray(body?.input ?? body?.messages)) return { changed: 0, saved: 0, skipped: 0 };
  const results = new Map();
  let saved = 0;
  let changed = 0;
  let skipped = 0;
  for (const [part, field] of imageFields(body)) {
    signal?.throwIfAborted();
    const url = part[field];
    if (prepared) prepared.push(null);
    const header = dataHeader.exec(url);
    if (!header) continue;
    const padding = url.endsWith('==') ? 2 : Number(url.endsWith('='));
    const length = Math.floor((url.length - header[0].length) * 3 / 4) - padding;
    if (length <= limit) continue;
    let result = results.get(url);
    if (result === undefined) {
      result = null;
      if (length <= maxSourceBytes && /^(png|jpe?g|webp)$/i.test(header[1])) {
        const encoded = url.slice(header[0].length);
        if (/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded)) {
          try {
            const bytes = Buffer.from(encoded, 'base64');
            if (bytes.length === length) {
              const key = useCache && [limit, strategy, createHash('sha256').update(bytes).digest('hex')].join(':');
              result = (key && recent.get(key)?.result) || await fitImage(bytes, signal, limit, strategy) || null;
              if (result && key && !signal?.aborted) remember(key, result);
            }
          } catch {}
        }
      }
      results.set(url, result);
    }
    signal?.throwIfAborted();
    if (result) {
      if (prepared) prepared[prepared.length - 1] = result.url;
      else part[field] = result.url;
      saved += result.saved;
      changed++;
    } else {
      if (strict) throw new ImageLimitError(limit);
      skipped++;
    }
  }
  signal?.throwIfAborted();
  return { changed, saved, skipped };
}

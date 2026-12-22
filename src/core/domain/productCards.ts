import { sha256Hex } from '../crypto/encoding';
import type { ProductCard } from './schema';

/**
 * Normalizes a product name so different sizes of the same item share one card
 * (e.g. "Куртка зимняя (р. 52-54/170-176)" -> "куртка зимняя").
 */
export function normalizeProductName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\(\s*р\.?\s*[^)]+\)/gi, ' ')
    .replace(/(?:^|\s)р\.?\s*\d{1,3}(?:[-/]\d{2,3})*/gi, ' ')
    .replace(/(?:^|\s)(?:размер|рост)\s*[:.]?\s*[\d\w/-]+/gi, ' ')
    .replace(/[«»"'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Deterministic ID derived from the normalized product name. */
export async function computeProductCardId(normalizedName: string): Promise<string> {
  const digest = await sha256Hex(`card:${normalizedName}`);
  return `card_${digest.slice(0, 16)}`;
}

function cardTokens(text: string): Set<string> {
  return new Set(
    normalizeProductName(text)
      .split(/[\s,.;:()/"'«»-]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 3),
  );
}

/**
 * Finds the best matching ProductCard for a request line item:
 * 1) Exact match on `normalizeProductName(itemName)`.
 * 2) Fuzzy fallback: token containment/Jaccard >= 0.72 with >= 2 shared tokens (length >= 3).
 */
export function findBestProductCard(
  itemName: string,
  cardsByNormalizedName: Map<string, ProductCard>,
): ProductCard | undefined {
  const norm = normalizeProductName(itemName);
  if (!norm) return undefined;
  const exact = cardsByNormalizedName.get(norm);
  if (exact) return exact;

  const targetTokens = cardTokens(norm);
  if (targetTokens.size < 2) return undefined;

  let bestCard: ProductCard | undefined;
  let bestScore = 0;

  for (const [key, card] of cardsByNormalizedName.entries()) {
    const candTokens = cardTokens(key);
    if (candTokens.size < 2) continue;
    let shared = 0;
    for (const tok of targetTokens) {
      if (candTokens.has(tok)) shared += 1;
    }
    if (shared < 2) continue;
    const minLen = Math.min(targetTokens.size, candTokens.size);
    const unionLen = targetTokens.size + candTokens.size - shared;
    const containment = shared / minLen;
    const jaccard = shared / unionLen;
    const score = Math.max(jaccard, containment * 0.92);
    if (score >= 0.72 && score > bestScore) {
      bestScore = score;
      bestCard = card;
    }
  }

  return bestCard;
}

/** Compresses any image Blob/File to a lightweight WebP/JPEG data URL in the browser. */
export async function compressImageBlob(
  blob: Blob,
  maxWidth = 480,
  quality = 0.78,
): Promise<string> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    throw new Error('Сжатие изображений доступно только в браузере.');
  }
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Не удалось прочитать изображение.'));
      el.src = objectUrl;
    });
    const ratio = img.width > maxWidth ? maxWidth / img.width : 1;
    const targetW = Math.max(1, Math.round(img.width * ratio));
    const targetH = Math.max(1, Math.round(img.height * ratio));
    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Не удалось инициализировать canvas.');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(img, 0, 0, targetW, targetH);
    const webp = canvas.toDataURL('image/webp', quality);
    if (webp.startsWith('data:image/webp')) return webp;
    return canvas.toDataURL('image/jpeg', quality);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Parses clipboard content copied by the KitFlow supplier bookmarklet
 * (JSON payload) or a plain URL string.
 */
export function parseClippedProduct(raw: string): Partial<ProductCard> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object') {
      const out: Partial<ProductCard> = {};
      if (typeof parsed.title === 'string' && parsed.title.trim()) {
        out.displayName = parsed.title.trim().slice(0, 160);
      }
      if (typeof parsed.article === 'string' && parsed.article.trim()) {
        out.article = parsed.article.trim().slice(0, 80);
      }
      if (typeof parsed.description === 'string' && parsed.description.trim()) {
        out.description = parsed.description.trim().slice(0, 1200);
      }
      if (typeof parsed.specs === 'string' && parsed.specs.trim()) {
        out.specs = parsed.specs.trim().slice(0, 800);
      }
      if (typeof parsed.url === 'string' && /^https?:\/\//i.test(parsed.url.trim())) {
        out.sourceUrl = parsed.url.trim();
      }
      if (typeof parsed.image === 'string' && /^https?:\/\//i.test(parsed.image.trim())) {
        out.imageDataUrl = parsed.image.trim();
      }
      if (Object.keys(out).length > 0) return out;
    }
  } catch {
    // Not JSON — try plain URL
  }

  if (/^https?:\/\/\S+$/i.test(trimmed)) {
    return { sourceUrl: trimmed };
  }
  return null;
}

/**
 * Builds a single-line browser bookmarklet that grabs product metadata from any
 * supplier product page (bypassing CORS & Cloudflare) and copies JSON to clipboard.
 */
export function buildSupplierBookmarklet(): string {
  const code = `(()=>{const g=s=>{const e=document.querySelector(s);return e?(e.content||e.textContent||'').trim():''};const d={title:g('meta[property="og:title"]')||g('h1')||document.title,description:g('meta[property="og:description"]')||g('meta[name="description"]'),article:g('[itemprop="sku"]')||g('.article,.sku,.code'),image:g('meta[property="og:image"]'),url:location.href};const s=JSON.stringify(d);if(navigator.clipboard){navigator.clipboard.writeText(s).then(()=>alert('KitFlow: карточка скопирована! Вставьте её в приложение.')).catch(()=>prompt('Скопируйте (Ctrl+C):',s))}else{prompt('Скопируйте (Ctrl+C):',s)}})()`;
  return `javascript:${code}`;
}

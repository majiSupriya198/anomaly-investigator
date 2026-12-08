// Full-page crawler screenshots are ~1900 x 10,000-20,000 px, beyond vision-model limits.
// For hero attributes (price, availability, name) the buy box sits in the first ~2,200 px, so we send a top crop.
import sharp from 'sharp';

export interface PreparedImage { data: Buffer; mediaType: 'image/jpeg'; crop: { width: number; height: number; srcWidth: number; srcHeight: number } }

export async function heroCrop(src: Buffer, cropHeight = 2200, outWidth = 1400): Promise<PreparedImage> {
  const img = sharp(src);
  const meta = await img.metadata();
  const w = meta.width ?? 1900, h = meta.height ?? cropHeight;
  const ch = Math.min(h, cropHeight);
  const data = await img.extract({ left: 0, top: 0, width: w, height: ch }).resize({ width: Math.min(outWidth, w) }).jpeg({ quality: 80 }).toBuffer();
  return { data, mediaType: 'image/jpeg', crop: { width: w, height: ch, srcWidth: w, srcHeight: h } };
}

/**
 * Full-page attributes (description, ingredients, GTIN, rich content…) usually sit below the buy box.
 * Cut the page into consecutive tiles so each stays legible to the model; coverage says whether the tiles reach the bottom.
 */
export async function pageTiles(src: Buffer, tileHeight = 2200, maxTiles = 6, outWidth = 1400): Promise<{ tiles: Buffer[]; coverage: 'full' | 'partial'; srcWidth: number; srcHeight: number }> {
  const meta = await sharp(src).metadata();
  const w = meta.width ?? 1900, h = meta.height ?? tileHeight;
  const n = Math.min(maxTiles, Math.ceil(h / tileHeight));
  const tiles: Buffer[] = [];
  for (let i = 0; i < n; i++) {
    const top = i * tileHeight, height = Math.min(tileHeight, h - top);
    if (height <= 0) break;
    tiles.push(await sharp(src).extract({ left: 0, top, width: w, height }).resize({ width: Math.min(outWidth, w) }).jpeg({ quality: 80 }).toBuffer());
  }
  return { tiles, coverage: n * tileHeight >= h ? 'full' : 'partial', srcWidth: w, srcHeight: h };
}

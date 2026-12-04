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

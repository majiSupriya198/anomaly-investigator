import { writeFile } from 'node:fs/promises';
import { heroCrop } from '../integrations/image.js';
import { fetchImage } from '../integrations/gcs.js';
const [url, out] = process.argv.slice(2);
const r = await fetchImage(url); const c = await heroCrop(r.data!); await writeFile(out, c.data); console.log(c.crop, c.data.length);

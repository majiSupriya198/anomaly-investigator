import { gcsTimeline } from '../integrations/gcsHistory.js';
import { crawlRefFromUrl } from '../integrations/gcs.js';
const [shot, from, to] = process.argv.slice(2);
const ref = crawlRefFromUrl(shot)!;
const t0 = Date.now();
const tl = await gcsTimeline({ retailer: ref.retailer, pageType: ref.pageType, objectId: ref.id, from, to });
for (const d of tl) console.log(d.date, d.docsStatus, d.gatherTimestamp?.slice(11,16) ?? '', 'price=', JSON.stringify(d.extractPrice), 'oos=', JSON.stringify(d.outOfStock)?.slice(0,40), d.reextracted ? 'REEXTRACTED' : '');
console.log((Date.now()-t0)+'ms');

// POC steps 1-2 (+ part of 4/5 inputs): Anomaly Hub metadata, occurrences, evidence samples, docs_json.
import { HubClient, parseEvidence, screenshotUrlOf } from '../integrations/hub.js';
import { crawlRefFromUrl, fetchDocsJson } from '../integrations/gcs.js';
import { POC_ANOMALIES, SAMPLES_PER_ANOMALY, saveJson } from './common.js';

const hub = new HubClient(process.env.HUB_BASE_URL ?? 'https://anomaly-hub.ef.uk.com', process.env.HUB_SESSION_TOKEN || undefined);

for (const { id, note } of POC_ANOMALIES) {
  const a = await hub.getAnomaly(id);
  const occ = await hub.getOccurrences(id);
  const { evidence_with_reasoning, evidence_urls, ...meta } = a as Record<string, unknown>;
  await saveJson(`${id}/anomaly.json`, { note, ...meta });

  // occurrences newest-first per API; summarise each
  const occSummary = occ.map((o) => {
    const ev = parseEvidence(o.evidence_with_reasoning);
    return {
      occurrence_id: o.id, occurred_at: o.occurred_at, verdict: o.verdict,
      samples: ev.length, has_sample_labels: !!o.sample_classifications,
    };
  });
  await saveJson(`${id}/occurrences.json`, occSummary);

  const latest = occ[0];
  const ev = parseEvidence(latest.evidence_with_reasoning);
  const labels = Array.isArray(latest.sample_classifications) ? latest.sample_classifications : null;
  console.log(`\n== ${a.retailer} ${a.attribute} ${a.issue_type}  verdict=${a.verdict} review=${a.review_status}`);
  console.log(`   first_seen=${a.first_seen_at} last_seen=${a.last_seen_at} occurrences=${occ.length} latest_samples=${ev.length}`);

  for (let i = 0; i < Math.min(SAMPLES_PER_ANOMALY, ev.length); i++) {
    const e = ev[i];
    const shot = screenshotUrlOf(e);
    const ref = shot ? crawlRefFromUrl(shot) : null;
    const docsRes = ref ? await fetchDocsJson(ref.docsUrl) : null;
    const docs = docsRes?.docs;
    const ctx = {
      sampleKey: { anomalyId: id, occurrenceId: latest.id, evidenceIndex: i },
      anomaly: { retailer: a.retailer, attribute: a.attribute, page_type: a.page_type, issue_type: a.issue_type,
        hub_verdict: a.verdict, review_status: a.review_status, anomaly_first_seen_at: a.first_seen_at, occurrence_at: latest.occurred_at },
      evidence: e,
      engineer_sample_label: labels?.[i] ?? null,
      crawl: ref,
      docs_json: docs ? { ...docs, extract: undefined, parsed: undefined,
        extract_attribute_value_at_docs_time: pick(docs.extract, a.attribute), parsed_price: docs.parsed?.price ?? null } : null,
      docs_status: docsRes?.status ?? null,
      checks: {
        productNo_metadata_vs_extract: docs ? docs.productNo === docs.extractProductNo : null,
        docs_reextracted_after_crawl: docs?.extractTimestamp && docs?.gatherTimestamp ? docs.extractTimestamp > docs.gatherTimestamp : null,
      },
    };
    await saveJson(`${id}/${latest.id}/${i}/context.json`, ctx);
    console.log(`   [${i}] productNo=${docs?.productNo ?? '?'} variant=${docs?.variant ?? '-'} crawl=${docs?.gatherTimestamp ?? ref?.date ?? '?'} ` +
      `hub_value=${JSON.stringify(e.attribute_value)?.slice(0, 40)} docs_status=${docsRes?.status} reextracted=${ctx.checks.docs_reextracted_after_crawl}`);
  }
}

function pick(obj: Record<string, unknown>, attribute: string) {
  // Hub attribute names look like "extract.price" or "`extract`.price"
  const key = attribute.replace(/`/g, '').replace(/^extract\./, '');
  const v = obj?.[key];
  return typeof v === 'string' ? v.slice(0, 200) : v ?? null;
}

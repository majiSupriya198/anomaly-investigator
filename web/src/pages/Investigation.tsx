import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Scatter, ComposedChart, Tooltip, XAxis, YAxis } from 'recharts';
import { TransformComponent, TransformWrapper } from 'react-zoom-pan-pinch';
import { api } from '../api';
import { ClassBadge, ConfBadge, ErrorBox, EvidenceBadge, Field, ReasonBadge, Section, StatusPill, TypeBadge, classLabel, day, rc } from '../components/ui';

const ROLE_LABEL: Record<string, string> = { anomaly_date: 'Anomaly date (compared)', A_previous_success: 'Previous successful (context)', B_first_anomaly: 'First anomaly', C_latest: 'Latest (context)' };
const AGENT_LABEL: Record<string, string> = { jsonld_check: 'JSON-LD (page source) agent', anomaly_investigation: 'Anomaly investigation agent', product_identification: 'Product identification agent', historical_data: 'Historical data agent', screenshot_comparison: 'Screenshot comparison agent', reason_check: 'AI reason check agent', dom_check: 'Archived page check', root_cause: 'Root cause analysis agent', reinvestigation: 'Second-stage re-investigation', product_identification_stage2: 'Product identification (stage 2)', root_cause_stage2: 'Root cause analysis (stage 2)' };


export default function Investigation({ engineer }: { engineer: string }) {
  const { id } = useParams();
  const [inv, setInv] = useState<any>(null);
  const [history, setHistory] = useState<any>(null);
  const [shots, setShots] = useState<any>(null);
  const [agents, setAgents] = useState<any>(null);
  const [validation, setValidation] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const i = await api<any>(`/api/investigations/${id}`);
      setInv(i);
      const [h, s, a, v] = await Promise.all([
        api<any>(`/api/investigations/${id}/history`), api<any>(`/api/investigations/${id}/screenshots`),
        api<any>(`/api/investigations/${id}/agent-results`), api<any>(`/api/investigations/${id}/validation`),
      ]);
      setHistory(h); setShots(s); setAgents(a); setValidation(v); setError(null);
    } catch (e) { setError((e as Error).message); }
  }, [id]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (!inv || !['QUEUED', 'RUNNING'].includes(inv.status)) return; const t = setInterval(load, 2500); return () => clearInterval(t); }, [inv?.status, load]);

  if (error && !inv) return <ErrorBox error={error} />;
  if (!inv) return <p className="text-slate-500">Loading…</p>;
  const ctx = inv.context, d = inv.decision;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link to="/" className="text-xs text-brand hover:underline">← Dashboard</Link>
          <h1 className="mt-1 text-2xl">Investigation #{inv.serial_no ?? inv.id} {inv.product_name ? `· ${inv.product_name}` : ''}</h1>
          <p className="font-mono text-xs text-slate-500">{inv.upload_id != null && <span className="font-sans font-semibold text-slate-700">Upload #{inv.upload_id} · </span>}{inv.sample_key} · pipeline {inv.pipeline_version}</p>
        </div>
        <div className="flex items-center gap-2">
          <StatusPill value={inv.status} />
          <button className="btn-ghost" onClick={async () => { await api(`/api/investigations/${inv.id}/rerun`, { method: 'POST', json: {} }); load(); }} disabled={['QUEUED', 'RUNNING', 'NOT_WEB_RETAILER'].includes(inv.status)}>Re-run</button>
        </div>
      </div>
      {inv.status === 'NOT_WEB_RETAILER' && (
        <div className="rounded-lg border border-violet-200 bg-violet-50 px-3 py-2 text-sm text-violet-900">
          <b>Not a web retailer.</b> {inv.skipped?.reason ?? 'App / 3P / API retailer sample without a screenshot URL, so it was not investigated'}. It is not a failure and has no classification; it is kept for the report.
        </div>
      )}
      {inv.prefetch_hold && (
        <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-900">
          Waiting for the history prefetch of its group ({inv.prefetch_hold.group}, group {inv.prefetch_hold.position} of {inv.prefetch_hold.groups}). It starts as soon as that group is fetched, and by {new Date(inv.prefetch_hold.until).toLocaleTimeString()} at the latest.
        </div>
      )}
      <ErrorBox error={error ?? (inv.last_error ? `Last error: ${inv.last_error}` : null)} />
      {inv.vision_provider === 'mock' && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          No vision model is configured, so the anomaly-date screenshot is not read and the extracted value cannot be compared with it. Price samples fall back to the crawler's archived page (capped at a score of 79: engineer approval only); other attributes stay in manual review. Add a vision API key on the server to enable screenshot comparison.
        </div>
      )}

      <Section letter="A" title="Anomaly information">
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          <Field k="Anomaly ID"><span className="font-mono text-xs">{inv.anomaly_id}</span></Field>
          <Field k="Retailer">{inv.retailer}</Field>
          <Field k="Country">{inv.country}</Field>
          <Field k="ProductNo">{inv.product_no}</Field>
          <Field k="Product URL">{inv.product_url ? <a className="text-brand hover:underline" href={inv.product_url} target="_blank" rel="noreferrer">{inv.product_url.replace(/^https?:\/\//, '').slice(0, 60)}</a> : null}</Field>
          <Field k="Attribute"><span className="font-mono text-xs">{inv.attribute}</span> <TypeBadge value={inv.issue_type} /></Field>
          <Field k="Anomaly date (compared crawl)">{day(inv.detected_at)}{ctx?.anomaly?.first_seen_at && <span className="text-xs text-slate-500"> · anomaly first seen {day(ctx.anomaly.first_seen_at)}</span>}</Field>
          <Field k="Extracted on the anomaly date"><span className="font-mono">{inv.anomaly_date ? (inv.anomaly_date.extracted.value == null ? (inv.anomaly_date.extracted.source === 'unknown' ? 'unknown' : 'NULL') : String(inv.anomaly_date.extracted.value)) : inv.current_value ?? 'NULL'}</span>{inv.anomaly_date && <span className="ml-1 text-xs text-slate-500">({inv.anomaly_date.extracted.source.replace(/_/g, ' ')})</span>}</Field>
          <Field k={ctx?.anomaly?.issue_type === 'null-issues' ? 'Value the detector saw on the page' : 'Value in Hub evidence'}><span className="font-mono">{ctx?.evidence?.attribute_value ?? 'NULL'}</span></Field>
          <Field k="Hub verdict / review">{ctx?.anomaly?.verdict ?? '—'} / {inv.hub_review_status ?? 'not reviewed'}</Field>
          <Field k="Upstream detection">{ctx?.evidence?.detected_via ?? '—'}</Field>
          <Field k="docs_json">{ctx?.docs?.docsUrl ? <a className="text-brand hover:underline" href={ctx.docs.docsUrl} target="_blank" rel="noreferrer">open</a> : 'unavailable'}{ctx?.checks?.docs_reextracted_after_crawl && <span className="ml-1 text-xs text-amber-700">(re-extracted later)</span>}</Field>
        </div>
        {ctx?.evidence?.reasoning && <p className="mt-4 rounded-lg bg-slate-50 p-3 text-xs text-slate-600"><span className="font-semibold">AI-detected reason (input, not ground truth):</span> {String(ctx.evidence.reasoning).slice(0, 600)}</p>}
      </Section>

      <Section letter="B" title="Screenshot comparison" right={shots && <span className="text-xs text-slate-500">provider: {shots.provider} · {shots.vision?.verdict?.toLowerCase()}</span>}>
        {shots ? (
          <>
            <div className="grid gap-4 md:grid-cols-3">
              {shots.shots.map((s: any) => <Shot key={s.role} s={s} />)}
            </div>
            <div className="mt-4 grid gap-3 text-sm md:grid-cols-4">
              <Field k="Same product across shots">{shots.vision.same_product_across_shots}</Field>
              <Field k="Layout changed">{String(shots.vision.layout_changed ?? '—')}</Field>
              <Field k="Legitimate value change">{String(shots.vision.legitimate_value_change ?? '—')}</Field>
              <Field k="Model confidence (input only)">{shots.vision.model_confidence}</Field>
            </div>
            <p className="mt-3 text-sm text-slate-600">{shots.vision.screenshot_comparison_summary}</p>
          </>
        ) : <p className="text-sm text-slate-500">{inv.status === 'OUT_OF_SCOPE' ? 'Attribute is outside the MVP scope (price).' : 'Not available yet.'}</p>}
      </Section>

      <Section letter="C" title="Cross-attribute validation" right={d?.score && <span className="text-xs text-slate-500">evidence path: {d.evidence_path?.toLowerCase()}</span>}>
        <CrossAttribute inv={inv} />
      </Section>

      <Section letter="D" title="Historical data" right={history && <span className="text-xs text-slate-500">{history.window.start} → {history.window.end} · as-of {history.as_of.slice(0, 16).replace('T', ' ')}</span>}>
        {history ? <History h={history} /> : <p className="text-sm text-slate-500">Not available.</p>}
      </Section>

      <Section letter="E" title="Agent investigation results" right={agents && <span className="text-xs text-slate-500">run {agents.run}</span>}>
        <div className="grid gap-3 md:grid-cols-2">
          {agents?.results.map((r: any) => <AgentCard key={r.agent} r={r} />)}
        </div>
      </Section>

      <Section letter="F" title="AI decision" right={inv.stage === 2 && <span className="rounded bg-sky/15 px-2 py-0.5 text-xs text-brand">resolved by second-stage investigation</span>}>
        {d ? (<>
          {d.comparison ? <Comparison c={d.comparison} /> : <p className="mb-4 rounded bg-slate-50 px-3 py-2 text-xs text-slate-500">Stored before compare-v3: no same-date comparison record. Re-run to compare the anomaly-date screenshot.</p>}
          {inv.jsonld && <DomCheck l={inv.jsonld} best={inv.recommended_value} status={inv.dom_status} shot={inv.screenshot_status} />}
          {inv.reason_check?.assessment && <ReasonCheck r={inv.reason_check} />}
          <div className="grid gap-5 lg:grid-cols-2">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-3"><ClassBadge value={d.classification} /><span className="text-sm">Root cause: <b>{rc(d.root_cause)}</b></span><span className="text-sm">Confidence: <ConfBadge value={d.confidence} />{d.confidence_score != null && <b className="ml-1">{d.confidence_score}/100</b>}</span><span className="font-mono text-xs text-slate-500">rule {d.rule_id}</span></div>
              {d.root_cause_detail && <p className="text-xs text-slate-600">Detail: <b>{d.root_cause_detail.replace(/_/g, ' ').toLowerCase()}</b>{d.retailer_rule && <> · retailer rule <span className="font-mono">{d.retailer_rule.id} v{d.retailer_rule.version}</span> ({d.retailer_rule.basis})</>}</p>}
              {d.eligibility && <p className="text-xs"><span className="label mr-1">Automation</span>{d.eligibility === 'AUTO' ? 'eligible for automatic submission' : d.eligibility === 'APPROVAL' ? 'needs engineer approval before submission' : 'manual review: no Hub action'}</p>}
              {d.proposed && <p className="rounded bg-amber-50 px-2 py-1 text-xs text-amber-900">Proposed (below the automation threshold): {classLabel(d.proposed.classification)} / {rc(d.proposed.root_cause)}</p>}
              <p className="text-sm">{d.reason}</p>
              <p className="text-sm"><span className="label mr-1">Recommended action</span>{d.recommended_action}{d.retry_recommended && ' (retry crawl recommended)'}</p>
              <List title="Supporting evidence" items={d.supporting_evidence} />
              <List title="Contradictory evidence" items={d.contradictory_evidence} tone="text-rose-700" />
              <List title="Missing evidence" items={d.missing_evidence ?? []} tone="text-slate-500" />
              {d.open_questions?.length > 0 && <p className="text-xs text-slate-600"><span className="label mr-1">Open questions</span>{d.open_questions.map((q: string) => q.replace(/_/g, ' ').toLowerCase()).join(' · ')}</p>}
              {d.score && <ScoreBars score={d.score} />}
              {inv.reinvestigation && <Reinvestigation re={inv.reinvestigation} />}
              <div className="flex flex-wrap gap-1.5">{Object.entries(d.evidence_completeness).map(([k, ok]) => <span key={k} className={`rounded px-1.5 py-0.5 text-[11px] ${ok ? 'bg-emerald-50 text-emerald-800' : 'bg-slate-100 text-slate-500'}`}>{ok ? '✓' : '✗'} {k.replace(/_/g, ' ')}</span>)}</div>
              {validation && <ValidationBox v={validation} />}
            </div>
            <FeedbackForm inv={inv} engineer={engineer} onSaved={load} />
          </div>
        </>) : <p className="text-sm text-slate-500">No decision yet.</p>}
      </Section>

      <Section letter="G" title="Anomaly Hub action" right={<span className="text-xs text-slate-500">mode: {inv.hub_action_mode}</span>}>
        <HubAction inv={inv} engineer={engineer} onChange={load} />
      </Section>
    </div>
  );
}

const RESULT_LABEL: Record<string, string> = { MATCH: 'Match', MISMATCH: 'Mismatch', MISSING_IN_EXTRACTION: 'Visible on screenshot, missing in extraction', EXTRACTED_BUT_NOT_DISPLAYED: 'Extracted, but not shown on screenshot', BOTH_ABSENT: 'Absent in both', NOT_COMPARABLE: 'Not comparable' };

/** Extracted value vs screenshot value for the same (anomaly-date) crawl. */
function Comparison({ c }: { c: any }) {
  const tone = c.result === 'MATCH' || c.result === 'BOTH_ABSENT' && c.final_classification === 'FALSE_ANOMALY' ? 'border-emerald-200 bg-emerald-50' : c.result === 'NOT_COMPARABLE' || c.final_classification === 'MANUAL_REVIEW' ? 'border-slate-200 bg-slate-50' : 'border-rose-200 bg-rose-50';
  const v = (x: unknown) => (x == null ? 'NULL' : typeof x === 'string' ? x : JSON.stringify(x));
  return (
    <div className={`mb-5 rounded-lg border p-4 ${tone}`}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-ink">Same-date comparison · {c.attribute}</h3>
        <span className="text-sm"><b>{c.result === 'MISSING_IN_EXTRACTION' && c.screenshot_value_state !== 'DISPLAYED' ? 'In the page source, missing in extraction' : RESULT_LABEL[c.result] ?? c.result}</b> → {classLabel(c.final_classification === 'MANUAL_REVIEW' ? 'NEEDS_MANUAL_REVIEW' : c.final_classification)}</span>
      </div>
      <div className="grid gap-3 text-sm md:grid-cols-2">
        <div className="rounded-md bg-white p-3 ring-1 ring-slate-200">
          <div className="label">Extracted ({c.extracted_source?.replace(/_/g, ' ')})</div>
          <div className="font-mono text-base">{c.extracted_source === 'unknown' ? 'unknown' : v(c.extracted_value)}</div>
          <div className="text-xs text-slate-500">normalised: {c.normalized_extracted} · {day(c.extracted_ts)}</div>
        </div>
        <div className="rounded-md bg-white p-3 ring-1 ring-slate-200">
          <div className="label">Screenshot ({c.screenshot_value_state?.replace(/_/g, ' ').toLowerCase()})</div>
          <div className="font-mono text-base">{c.screenshot_value ?? (c.screenshot_value_state === 'ABSENT' ? 'not shown' : '—')}</div>
          <div className="text-xs text-slate-500">normalised: {c.normalized_screenshot} · {day(c.screenshot_ts)}{c.screenshot_date_matches === false && <b className="text-rose-700"> · not the anomaly date</b>}</div>
          {c.screenshot_absence_evidence && <div className="text-xs text-slate-600">absence shown by “{c.screenshot_absence_evidence}”</div>}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
        <span>Anomaly date: {day(c.anomaly_timestamp)}</span>
        <span>Screenshot valid: {c.screenshot_valid ? 'yes' : 'no'}</span>
        <span>Readable: {c.screenshot_readable ? 'yes' : 'no'}</span>
        <span>Product identity: {c.identity_match?.toLowerCase()}{c.identity_on_screenshot ? ' (on screenshot)' : ''}</span>
      </div>
      <p className="mt-2 text-sm">{c.explanation}</p>
    </div>
  );
}

const CLAIM: Record<string, string> = { VALUE_ON_PAGE: 'The value is on the page and the crawler missed it', NOT_ON_PAGE: 'The page has no value', OUT_OF_STOCK: 'No value because the product is out of stock', RENDERING_ISSUE: 'The page did not render', NO_ANALYSIS: 'None: the detector\'s own analysis failed', UNCLEAR: 'Unclear' };
/** Null anomalies: what the detector claimed, what the second look found, and whether the screenshot supports the claim. */
function ReasonCheck({ r }: { r: any }) {
  const c = r.check;
  return (
    <div className="mb-5 rounded-lg border border-indigo-200 bg-indigo-50/50 p-4 text-sm">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-semibold text-ink">AI-detected reason, checked against the evidence</h3><ReasonBadge value={r.assessment.status} /></div>
      <p>{r.assessment.explanation}</p>
      <div className="mt-3 grid gap-3 md:grid-cols-3">
        <Field k="Detector's claim">{CLAIM[r.reason.claim] ?? r.reason.claim}{r.reason.claimed_value && <div className="font-mono text-xs">{r.reason.claimed_value.slice(0, 200)}</div>}</Field>
        <Field k="What was expected">{r.reason.expectation ?? 'Not stated'}{r.reason.expected_in?.length > 0 && <div className="mt-1 text-xs">Headings named: {r.reason.expected_in.map((h: string) => `“${h}”`).join(', ')}</div>}</Field>
        <Field k="Does the page meet it?">{r.list_markup === 'PARAGRAPH' ? <><b>No.</b> The text is one paragraph with no bullet markers or list items.</> : c?.meets_expectation && c.meets_expectation !== 'NO_EXPECTATION' ? <><b>{rc(c.meets_expectation)}.</b> {c.expectation_note}</> : c ? 'No expectation stated' : r.assessment.status === 'SUPPORTED' ? 'Yes, both readings agree' : 'Not checked'}</Field>
        <Field k="Second look">{c ? c.explanation : `Not needed: ${r.trigger}`}</Field>
        <Field k="Page source">{r.claimed_in_source == null ? 'Not checked' : r.claimed_in_source ? 'Contains the claimed text' : 'Does not contain the claimed text'}{c?.collapsed_section && <div className="text-xs">Closed section: “{c.collapsed_section}”</div>}{r.structured_value && <div className="text-xs">Structured data: “{r.structured_value.slice(0, 120)}”</div>}</Field>
      </div>
    </div>
  );
}

function Shot({ s }: { s: any }) {
  const f = s.finding;
  const bbox: number[] | null = f?.attribute_bbox ?? null;
  const [hl, setHl] = useState(true);
  return (
    <div className="flex min-w-0 flex-col rounded-lg border border-slate-200">
      <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2">
        <div><div className="text-sm font-semibold text-ink">{ROLE_LABEL[s.role]}</div><div className="text-xs text-slate-500">{day(s.ts)} · extracted <span className="font-mono">{s.extracted == null ? 'NULL' : String(s.extracted)}</span></div></div>
        {s.url && <a className="text-xs text-brand hover:underline" href={s.url} target="_blank" rel="noreferrer">full page</a>}
      </div>
      <div className="relative h-80 overflow-hidden bg-slate-100">
        {s.crop_url ? (
          <TransformWrapper minScale={1} maxScale={8} wheel={{ step: 0.15, activationKeys: ['Control', 'Meta'] }} doubleClick={{ mode: 'zoomIn' }}>
            {({ zoomIn, zoomOut, resetTransform }) => (<>
            <div className="absolute right-2 top-2 z-10 flex gap-1">
              {[['+', () => zoomIn()], ['−', () => zoomOut()], ['⟲', () => resetTransform()]].map(([l, fn]) => (
                <button key={l as string} type="button" onClick={fn as () => void} className="grid h-7 w-7 place-items-center rounded-md bg-white/90 text-sm font-semibold shadow ring-1 ring-slate-200 hover:bg-white" aria-label={`zoom ${l}`}>{l as string}</button>
              ))}
            </div>
            <TransformComponent wrapperStyle={{ width: '100%', height: '100%' }} contentStyle={{ width: '100%' }}>
              <div className="relative w-full">
                <img src={s.crop_url} alt={`${ROLE_LABEL[s.role]} screenshot (top of page)`} className="block w-full" />
                {bbox && hl && <div className="pointer-events-none absolute border-2 border-accent bg-accent/10" style={{ left: `${bbox[0] * 100}%`, top: `${bbox[1] * 100}%`, width: `${bbox[2] * 100}%`, height: `${bbox[3] * 100}%` }} />}
              </div>
            </TransformComponent>
            </>)}
          </TransformWrapper>
        ) : <div className="grid h-full place-items-center text-sm text-slate-500">{s.url ? `Screenshot unavailable (HTTP ${s.http_status ?? '?'})` : 'No screenshot for this role'}</div>}
      </div>
      <div className="space-y-1 p-3 text-xs">
        <div className="flex items-center justify-between text-slate-500"><span>Zoom: buttons, double-click, or Ctrl/⌘ + scroll</span>{bbox && <label className="flex items-center gap-1"><input type="checkbox" checked={hl} onChange={(e) => setHl(e.target.checked)} /> highlight attribute</label>}</div>
        {f ? (
          <>
            <div>Visible value: <b className="font-mono">{f.visible_attribute_value ?? '—'}</b> ({(f.value_state ?? f.attribute_visibility)?.toLowerCase()})</div>
            {f.absence_evidence && <div>Absence shown by: “{f.absence_evidence}”</div>}
            {f.availability_shown && f.availability_shown !== 'UNKNOWN' && <div>Availability shown: {f.availability_shown.replace(/_/g, ' ').toLowerCase()}</div>}
            <div>Product: {f.product_identity?.toLowerCase()} {f.visible_product_number ? `· read ${f.visible_product_number}` : ''}</div>
            <div>Page: {f.page_loading_status?.toLowerCase().replace(/_/g, ' ')}{f.website_error !== 'NONE' ? ` · ${f.website_error}` : ''}{f.overlay_hides_attribute ? ' · overlay hides attribute' : ''}</div>
            {f.out_of_stock_shown && <div>Out of stock: “{f.out_of_stock_text}”</div>}
            {f.other_values_that_could_be_confused?.length > 0 && <div>Confusable values: {f.other_values_that_could_be_confused.join('; ')}</div>}
            <p className="text-slate-600">{f.observations}</p>
          </>
        ) : <p className="text-slate-500">No AI observations.</p>}
      </div>
    </div>
  );
}

function History({ h }: { h: any }) {
  if (h.attr) return <AttributeHistory h={h} a={h.attr} />;
  return <PriceHistory h={h} />;
}

const STATE_TONE: Record<string, string> = { VALUE: 'bg-[#1F22B2]', ABSENT: 'bg-rose-500', UNPARSEABLE: 'bg-amber-500' };

/** History of a non-price attribute: a line for numeric kinds, a value timeline (which value, when it changed) for the rest. */
function AttributeHistory({ h, a }: { h: any; a: any }) {
  const st = a.stats;
  const [showAll, setShowAll] = useState(false);
  const real = useMemo(() => (a.rows as any[]).filter((r) => !r.imputed), [a]);
  const palette = useMemo(() => {
    const keys = new Map<string, string>();
    const colors = ['#1F22B2', '#5AAFFE', '#C231FF', '#0f766e', '#b45309', '#64748b', '#be185d', '#4d7c0f'];
    (st?.top_values ?? []).forEach((v: any, i: number) => keys.set(v.display, colors[i % colors.length]!));
    return keys;
  }, [st]);
  if (!st) return (
    <div className="space-y-2 text-sm">
      <p className="text-slate-600">No history of <span className="font-mono">{a.attribute}</span> for this product{a.unavailable_reason ? `: ${a.unavailable_reason}` : ' in the window'}.</p>
      {h.stats && <p className="text-xs text-slate-500">Crawl history exists ({h.stats.real_crawls} real crawls in the window), but it doesn't carry this attribute's values.</p>}
      <details className="text-xs"><summary className="cursor-pointer text-slate-500">SQL</summary><pre className="mt-2 overflow-auto rounded bg-slate-900 p-3 text-slate-100">{h.query.sql}</pre></details>
    </div>
  );
  const rows = showAll ? [...a.rows].reverse() : [...a.rows].reverse().slice(0, 30);
  const firstFail = st.first_failure_at_or_after?.ts?.slice(0, 10);
  const data = real.map((r: any) => ({ ts: r.ts.slice(0, 10), value: r.numeric, missing: r.state === 'ABSENT' ? 0 : null, raw: r.value ?? 'NULL' }));
  const colorOf = (r: any) => (r.state === 'VALUE' ? palette.get(r.display) ?? '#94a3b8' : r.state === 'ABSENT' ? '#e11d48' : '#f59e0b');
  return (
    <div className="space-y-4">
      <p className="text-xs text-slate-500">History of <span className="font-mono text-slate-700">{a.attribute}</span> ({a.kind.replace('_', ' ')}) from <span className="font-mono">{a.column}</span>.</p>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        <Field k="Real crawls">{st.real_crawls} <span className="text-xs text-slate-500">(+{st.imputed_rows} imputed)</span></Field>
        <Field k="With value">{st.success_pct}%</Field>
        <Field k="Absent / unusable">{st.absent} / {st.unparseable}</Field>
        <Field k="Distinct values · changes">{st.distinct_values} · {st.value_changes}</Field>
        <Field k="Baseline (last 7)"><span className="break-words">{st.baseline_display ?? '—'}</span> <span className="text-xs text-slate-500">{st.baseline_reliability.toLowerCase()}</span>{st.baseline_stability === 'SHIFTED' && <div className="text-xs font-medium text-rose-700">shifted · long-run {st.long_run_display}</div>}</Field>
        <Field k="Last success">{day(st.last_success_before_anchor?.ts)}</Field>
      </div>
      {st.view === 'numeric' ? (
        <ResponsiveContainer width="100%" height={220}>
          <ComposedChart data={data} margin={{ top: 8, right: 16, left: 0, bottom: 0 }}>
            <CartesianGrid stroke="#e2e8f0" vertical={false} />
            <XAxis dataKey="ts" fontSize={11} minTickGap={40} />
            <YAxis fontSize={11} width={60} label={st.unit ? { value: st.unit, angle: -90, position: 'insideLeft', fontSize: 11, fill: '#64748b' } : undefined} />
            <Tooltip formatter={(v: any, n: any, p: any) => (n === 'missing' ? ['absent', 'extracted'] : [p.payload.raw, 'extracted'])} />
            {st.baseline_numeric != null && <ReferenceLine y={st.baseline_numeric} stroke="#5AAFFE" strokeDasharray="4 4" />}
            {firstFail && <ReferenceLine x={firstFail} stroke="#C231FF" label={{ value: 'first anomaly', fontSize: 11, fill: '#C231FF', position: 'insideTopRight' }} />}
            <Line type="stepAfter" dataKey="value" stroke="#1F22B2" dot={false} strokeWidth={2} connectNulls={false} isAnimationActive={false} />
            <Scatter dataKey="missing" fill="#e11d48" shape="cross" isAnimationActive={false} />
          </ComposedChart>
        </ResponsiveContainer>
      ) : (
        <div>
          <div className="mb-1 flex justify-between text-[11px] text-slate-500"><span>{day(real[0]?.ts)}</span><span>value per crawl</span><span>{day(real.at(-1)?.ts)}</span></div>
          <div className="flex h-8 w-full overflow-hidden rounded border border-slate-200" role="img" aria-label={`Value timeline of ${a.attribute}`}>
            {real.map((r: any, i: number) => (
              <div key={i} title={`${r.ts.slice(0, 10)} · ${r.state === 'VALUE' ? r.display : r.state === 'ABSENT' ? 'absent' : r.display}`}
                className={`h-full flex-1 ${r.ts.slice(0, 10) === firstFail ? 'ring-2 ring-inset ring-[#C231FF]' : ''}`} style={{ background: colorOf(r), minWidth: 1 }} />
            ))}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
            {st.top_values.map((v: any) => (
              <span key={v.display} className="flex max-w-md items-center gap-1.5"><span className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: palette.get(v.display) }} /><span className="truncate" title={v.display}>{v.display}</span><span className="text-slate-400">×{v.count}</span></span>
            ))}
            {st.absent > 0 && <span className="flex items-center gap-1.5"><span className={`inline-block h-2.5 w-2.5 rounded-sm ${STATE_TONE.ABSENT}`} />absent ×{st.absent}</span>}
            {st.unparseable > 0 && <span className="flex items-center gap-1.5"><span className={`inline-block h-2.5 w-2.5 rounded-sm ${STATE_TONE.UNPARSEABLE}`} />unusable ×{st.unparseable}</span>}
            {firstFail && <span className="flex items-center gap-1.5"><span className="inline-block h-2.5 w-2.5 rounded-sm ring-2 ring-[#C231FF]" />first anomaly {firstFail}</span>}
          </div>
        </div>
      )}
      {st.changes.length > 0 && (
        <details className="text-sm" open={st.changes.length <= 5}>
          <summary className="cursor-pointer text-slate-600">{st.value_changes} value change{st.value_changes === 1 ? '' : 's'}{st.value_changes > st.changes.length ? ` (latest ${st.changes.length})` : ''}</summary>
          <ul className="mt-2 space-y-1 text-xs">{[...st.changes].reverse().map((c: any) => (
            <li key={c.ts} className="flex gap-2"><span className="whitespace-nowrap text-slate-500">{c.ts.slice(0, 16).replace('T', ' ')}</span><span className="break-words"><span className="text-slate-500">{c.from}</span> → <span className="font-medium">{c.to}</span></span></li>
          ))}</ul>
        </details>
      )}
      {st.notes.length > 0 && <List title="History notes" items={st.notes} tone="text-amber-800" />}
      <div className="max-h-96 overflow-auto rounded-lg border border-slate-200">
        <table className="data">
          <thead className="sticky top-0"><tr><th>Crawl</th><th>Extracted</th><th>Normalised</th><th>Versions</th><th>Screenshot</th></tr></thead>
          <tbody>{rows.map((r: any) => (
            <tr key={r.ts} className={r.imputed ? 'text-slate-400' : ''}>
              <td className="whitespace-nowrap">{r.ts.slice(0, 16).replace('T', ' ')}{r.imputed && ' (imputed)'}</td>
              <td className="max-w-md font-mono text-xs"><div className="line-clamp-2 break-words" title={r.value ?? 'NULL'}>{r.value ?? 'NULL'}</div></td>
              <td className={`max-w-xs text-xs ${r.state === 'ABSENT' ? 'text-rose-700' : r.state === 'UNPARSEABLE' ? 'text-amber-700' : ''}`}><div className="line-clamp-2 break-words">{r.display}</div></td>
              <td className="text-xs">{r.versions}</td>
              <td>{r.screenshot_url ? <a className="text-xs text-brand hover:underline" href={r.screenshot_url} target="_blank" rel="noreferrer">open</a> : '—'}</td>
            </tr>))}</tbody>
        </table>
      </div>
      {a.rows.length > 30 && <button className="btn-ghost" onClick={() => setShowAll(!showAll)}>{showAll ? 'Show recent 30' : `Show all ${a.rows.length} rows`}</button>}
      <details className="text-xs"><summary className="cursor-pointer text-slate-500">SQL ({h.query.cached ? 'cached' : `${h.query.ms} ms`})</summary><pre className="mt-2 overflow-auto rounded bg-slate-900 p-3 text-slate-100">{h.query.sql}</pre></details>
    </div>
  );
}

function PriceHistory({ h }: { h: any }) {
  const st = h.stats;
  const data = useMemo(() => h.rows.filter((r: any) => !r.imputed).map((r: any) => {
    const v = r.amount ?? null;
    return { ts: r.ts.slice(0, 10), value: v, missing: v == null ? 0 : null, raw: r.extract_price ?? 'NULL', oos: r.oos };
  }), [h]);
  const [showAll, setShowAll] = useState(false);
  const rows = showAll ? [...h.rows].reverse() : [...h.rows].reverse().slice(0, 30);
  if (!st) return <p className="text-sm text-slate-500">No historical rows for this product in the window.</p>;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
        <Field k="Real crawls">{st.real_crawls} <span className="text-xs text-slate-500">(+{st.imputed_rows} imputed)</span></Field>
        <Field k="With value">{st.success_pct}%</Field>
        <Field k="NULL / empty / zero">{st.null_or_empty} / {st.zero}</Field>
        <Field k="Days without crawl">{st.missing_days}</Field>
        <Field k="Baseline (last 7)">{st.stable_baseline_value ?? '—'} <span className="text-xs text-slate-500">{st.baseline_reliability.toLowerCase()}</span>{st.baseline_stability === 'SHIFTED' && <div className="text-xs font-medium text-rose-700">shifted · long-run {st.long_run_value}</div>}</Field>
        <Field k="Last success">{day(st.last_success_before_anchor?.ts)} · {st.last_success_before_anchor?.value ?? '—'}</Field>
      </div>
      <ResponsiveContainer width="100%" height={220}>
        <ComposedChart data={data} margin={{ top: 8, right: 16, left: 0, bottom: 0 }}>
          <CartesianGrid stroke="#e2e8f0" vertical={false} />
          <XAxis dataKey="ts" fontSize={11} minTickGap={40} />
          <YAxis fontSize={11} width={60} />
          <Tooltip formatter={(v: any, n: any, p: any) => (n === 'missing' ? ['NULL' + (p.payload.oos ? ` (OOS)` : ''), 'extracted'] : [p.payload.raw, 'extracted'])} />
          {st.stable_baseline_value != null && <ReferenceLine y={st.stable_baseline_value} stroke="#5AAFFE" strokeDasharray="4 4" />}
          {st.first_failure_at_or_after && <ReferenceLine x={st.first_failure_at_or_after.ts.slice(0, 10)} stroke="#C231FF" label={{ value: 'first anomaly', fontSize: 11, fill: '#C231FF', position: 'insideTopRight' }} />}
          <Line type="stepAfter" dataKey="value" stroke="#1F22B2" dot={false} strokeWidth={2} connectNulls={false} isAnimationActive={false} />
          <Scatter dataKey="missing" fill="#e11d48" shape="cross" isAnimationActive={false} />
        </ComposedChart>
      </ResponsiveContainer>
      {h.reextraction_changed.length > 0 && <p className="text-xs text-amber-700">{h.reextraction_changed.length} recent crawls were re-extracted later with a different value; the table shows the as-of value the detector saw.</p>}
      {st.notes.length > 0 && <List title="History notes" items={st.notes} tone="text-amber-800" />}
      <div className="max-h-96 overflow-auto rounded-lg border border-slate-200">
        <table className="data">
          <thead className="sticky top-0"><tr><th>Crawl</th><th>Extracted</th><th>Amount</th><th>Upstream parsed</th><th>Out of stock</th><th>Versions</th><th>Screenshot</th></tr></thead>
          <tbody>{rows.map((r: any) => (
            <tr key={r.ts} className={r.imputed ? 'text-slate-400' : ''}>
              <td className="whitespace-nowrap">{r.ts.slice(0, 16).replace('T', ' ')}{r.imputed && ' (imputed)'}</td>
              <td className="font-mono text-xs">{r.extract_price ?? 'NULL'}</td><td className="font-mono text-xs">{r.amount ?? '—'}</td><td className={`font-mono text-xs ${r.parsed_price != null && r.amount != null && Math.abs(r.parsed_price - r.amount) > 0.01 ? 'text-rose-700' : ''}`}>{r.parsed_price ?? '—'}</td>
              <td className="max-w-xs truncate text-xs">{r.oos ?? '—'}</td><td className="text-xs">{r.versions}</td>
              <td>{r.screenshot_url ? <a className="text-xs text-brand hover:underline" href={r.screenshot_url} target="_blank" rel="noreferrer">open</a> : '—'}</td>
            </tr>))}</tbody>
        </table>
      </div>
      {h.rows.length > 30 && <button className="btn-ghost" onClick={() => setShowAll(!showAll)}>{showAll ? 'Show recent 30' : `Show all ${h.rows.length} rows`}</button>}
      <details className="text-xs"><summary className="cursor-pointer text-slate-500">SQL ({h.query.cached ? 'cached' : `${h.query.ms} ms`})</summary><pre className="mt-2 overflow-auto rounded bg-slate-900 p-3 text-slate-100">{h.query.sql}</pre></details>
    </div>
  );
}

/** Product structured data (JSON-LD) in the archived page of the same crawl. It never says the value was displayed. */
function DomCheck({ l, best, status, shot }: { l: any; best?: { value: string; source: string } | null; status?: string | null; shot?: string | null }) {
  return (
    <div className="mb-5 rounded-lg border border-sky/40 bg-sky/5 p-4 text-sm">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-semibold text-ink">Page source (JSON-LD) next to the screenshot</h3><span className="flex gap-1.5"><EvidenceBadge value={shot} /><EvidenceBadge value={status} /></span></div>
      <p>{l.note}</p>
      {(l.value || l.products > 0) && <div className="mt-3 grid gap-3 md:grid-cols-3">
        <Field k="JSON-LD value">{l.value ? <span className="font-mono text-xs">{l.value.slice(0, 300)}</span> : 'None'}</Field>
        <Field k="Property path">{l.path ? <span className="break-all font-mono text-xs">{l.path}</span> : '—'}</Field>
        <Field k="Same product?"><b>{rc(l.identity.result)}</b>{l.identity.basis && <div className="text-xs">{l.identity.basis}</div>}</Field>
      </div>}
      {best && <p className="mt-2">Value to extract: <b className="font-mono">{best.value}</b> <span className="text-xs text-slate-500">({best.source}: the more specific value is used, JSON-LD when both say the same)</span></p>}
      <p className="mt-2 text-xs text-slate-500">{l.scripts} JSON-LD script(s), {l.products} product(s){l.malformed > 0 && `, ${l.malformed} unreadable`}{l.availability && ` · availability in the JSON-LD: ${l.availability}`}. Structured data shows what the page contained, not what was displayed.</p>
    </div>
  );
}
function AgentCard({ r }: { r: any }) {
  const summary = (() => {
    const o = r.output;
    if (!o) return null;
    switch (r.agent) {
      case 'anomaly_investigation': return `productNo ${o.docs?.productNo ?? '?'} · crawl ${day(o.anchor)} · docs_json ${o.docs_status ?? '—'}`;
      case 'product_identification': return `docs_json ${o.docs_json} · screenshot ${o.vision_B} · combined ${o.combined}`;
      case 'historical_data': if (o.attr) return o.attr.stats ? `${o.attr.attribute}: ${o.attr.stats.real_crawls} crawls · ${o.attr.stats.success_pct}% with value · ${o.attr.stats.value_changes} changes` : `${o.attr.attribute}: no history (${o.attr.unavailable_reason ?? 'no rows'})`;
        return o.stats ? `${o.stats.real_crawls} crawls · ${o.stats.success_pct}% with value · baseline ${o.stats.stable_baseline_value ?? '—'} (${o.stats.baseline_reliability.toLowerCase()})` : 'no history';
      case 'screenshot_comparison': return `${o.provider} · ${o.vision?.verdict} · ${o.shots.filter((s: any) => s.crop_file).length}/3 screenshots`;
      case 'reason_check': return `reason: ${rc(o.reason?.claim)} · ${o.check ? `second look: ${rc(o.check.text_role)}` : 'no second look'}`;
      case 'jsonld_check': return `${rc(o.status)}${o.value ? ` · ${o.value.slice(0, 80)}` : ''}`;
      case 'root_cause': return `${classLabel(o.classification)} · ${rc(o.root_cause)} · ${o.rule_id}`;
    }
    return null;
  })();
  return (
    <div className="rounded-lg border border-slate-200 p-3">
      <div className="flex items-center justify-between gap-2"><span className="text-sm font-semibold text-ink">{AGENT_LABEL[r.agent] ?? r.agent}</span><StatusPill value={r.status} /></div>
      {summary && <p className="mt-1 text-sm">{summary}</p>}
      {r.notes?.length > 0 && <ul className="mt-2 list-disc space-y-0.5 pl-4 text-xs text-slate-600">{r.notes.map((n: string, i: number) => <li key={i}>{n}</li>)}</ul>}
      {r.errors?.length > 0 && <ul className="mt-2 list-disc pl-4 text-xs text-rose-700">{r.errors.map((n: string, i: number) => <li key={i}>{n}</li>)}</ul>}
      <details className="mt-2 text-xs"><summary className="cursor-pointer text-slate-500">Raw input/output · {Math.max(0, new Date(r.finished_at).getTime() - new Date(r.started_at).getTime())} ms</summary>
        <pre className="mt-1 max-h-72 overflow-auto rounded bg-slate-900 p-2 text-[11px] text-slate-100">{JSON.stringify({ input: r.input, output: r.output }, (k, v) => (k === 'rows' && Array.isArray(v) ? `[${v.length} rows]` : v), 2)}</pre>
      </details>
    </div>
  );
}

const List = ({ title, items, tone }: { title: string; items: string[]; tone?: string }) => items?.length ? (
  <div><div className="label">{title}</div><ul className={`mt-1 list-disc space-y-0.5 pl-4 text-sm ${tone ?? ''}`}>{items.map((x, i) => <li key={i}>{x}</li>)}</ul></div>
) : null;

function ValidationBox({ v }: { v: any }) {
  return (
    <div className="rounded-lg bg-slate-50 p-3 text-xs">
      <div className="label mb-1">Validation</div>
      <div>Hub review (anomaly level, weak label): {v.hub_anomaly_review.review_status ?? 'none'}{v.hub_anomaly_review.agrees != null && ` → ${v.hub_anomaly_review.agrees ? 'agrees' : 'differs'}`}</div>
      {v.hub_sample_label && <div>Hub sample label: <span className="font-mono">{v.hub_sample_label}</span></div>}
      <div>Engineer feedback: {v.engineer_feedback ? `${classLabel(v.engineer_feedback.classification)} by ${v.engineer_feedback.engineer} (${v.engineer_feedback.agrees ? 'agrees' : 'disagrees'})` : 'none yet'}</div>
    </div>
  );
}

function FeedbackForm({ inv, engineer, onSaved }: { inv: any; engineer: string; onSaved: () => void }) {
  const [meta, setMeta] = useState<any>(null);
  const [cls, setCls] = useState<string>(''); // start empty so a label is a deliberate choice, not a click-through of the AI answer
  const [root, setRoot] = useState('');
  const [reason, setReason] = useState('');
  const [proposal, setProposal] = useState('');
  const [target, setTarget] = useState('DETERMINISTIC_RULE');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  useEffect(() => { api('/api/meta').then(setMeta).catch(() => {}); }, []);
  const disagrees = !!cls && cls !== inv.classification;

  const submit = async () => {
    setError(null); setSaved(null);
    try {
      const r = await api<any>(`/api/investigations/${inv.id}/feedback`, { method: 'POST', json: { engineer, engineer_classification: cls, engineer_root_cause: root || null, reason, rule_proposal: proposal || undefined, rule_target: target } });
      setSaved(`Saved feedback #${r.id}${r.rule_proposal_id ? ` and rule proposal #${r.rule_proposal_id} (pending review)` : ''}.`);
      setReason(''); setProposal(''); onSaved();
    } catch (e) { setError((e as Error).message); }
  };

  return (
    <div className="space-y-3 rounded-lg border border-slate-200 p-4">
      <h3 className="text-sm">Engineer review</h3>
      <p className="text-xs text-slate-500">Judge the screenshots yourself before choosing. Recorded locally as labelled feedback; never sent to Anomaly Hub and never changes rules on its own.</p>
      {inv.latest_feedback && <p className="text-xs text-slate-600">Latest label: {classLabel(inv.latest_feedback.engineer_classification)} by {inv.latest_feedback.engineer}. Saving adds a new label.</p>}
      <div className="grid grid-cols-3 gap-2">
        {(meta?.classifications ?? ['TRUE_ANOMALY', 'FALSE_ANOMALY', 'NEEDS_MANUAL_REVIEW']).map((c: string) => (
          <button key={c} type="button" onClick={() => setCls(c)} className={`btn justify-center border ${cls === c ? 'border-brand bg-brand text-white' : 'border-slate-300 bg-white'}`}>{classLabel(c)}</button>
        ))}
      </div>
      <label className="block"><span className="label">Confirmed root cause</span>
        <select className="input mt-1 w-full" value={root} onChange={(e) => setRoot(e.target.value)}>
          <option value="">—</option>{meta?.root_causes.map((r: string) => <option key={r} value={r}>{rc(r)}</option>)}
        </select>
      </label>
      <label className="block"><span className="label">Reason {disagrees && <span className="text-rose-700">(required: you disagree with the AI)</span>}</span>
        <textarea className="input mt-1 w-full" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Price is visible in the screenshot, but the extracted value is NULL." />
      </label>
      <details>
        <summary className="cursor-pointer text-xs text-slate-500">Propose a rule change (needs review by another engineer)</summary>
        <div className="mt-2 space-y-2">
          <select className="input w-full" value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="DETERMINISTIC_RULE">Deterministic rule</option><option value="RETAILER_CONFIG">Retailer-specific handling</option><option value="VISION_PROMPT">Vision agent instructions</option><option value="THRESHOLD">Classification threshold</option>
          </select>
          <textarea className="input w-full" rows={2} value={proposal} onChange={(e) => setProposal(e.target.value)} placeholder="What should change, and why" />
        </div>
      </details>
      <ErrorBox error={error} />
      {saved && <p className="text-sm text-emerald-700">{saved}</p>}
      <button className="btn-primary" disabled={!engineer.trim() || !cls || (disagrees && !reason.trim())} onClick={submit}>{!cls ? 'Choose a classification' : disagrees ? 'Save override' : 'Save label (agrees with AI)'}</button>
      {!engineer.trim() && <p className="text-xs text-rose-700">Enter your name in the header first.</p>}
    </div>
  );
}

function CrossAttribute({ inv }: { inv: any }) {
  const d = inv.decision, p = inv.product, page = inv.reinvestigation?.page_B;
  const av = inv.decision ? findAvailability(inv) : null;
  return (
    <div className="grid gap-4 md:grid-cols-3">
      <div className="space-y-1 text-sm">
        <div className="label">Availability</div>
        {av ? <><p><b>{av.state.replace(/_/g, ' ').toLowerCase()}</b>{av.price_lost_when_oos_started && <span className="ml-1 text-xs text-emerald-700">· price lost on the same crawl the product went out of stock</span>}</p>
          <ul className="space-y-0.5 text-xs text-slate-600">{av.signals.map((x: any, i: number) => <li key={i}><span className="font-mono">{x.source}</span>: {x.value.replace(/_/g, ' ').toLowerCase()}{x.raw ? ` — "${String(x.raw).slice(0, 90)}"` : ''} <span className="text-slate-400">({x.strength})</span></li>)}</ul></>
          : <p className="text-xs text-slate-500">No availability evidence.</p>}
      </div>
      <div className="space-y-1 text-sm">
        <div className="label">Price</div>
        <p className="text-xs">Crawler extracted: <span className="font-mono">{inv.current_value ?? 'NULL'}</span>{inv.context?.anomaly?.issue_type === 'null-issues' && <> · detector saw on page: <span className="font-mono">{String(inv.context?.evidence?.attribute_value ?? '—')}</span></>}</p>
        {page && <p className="text-xs">Archived page offer for this product: {page.jsonld.hero_offer ? <b>{page.jsonld.hero_offer.price ?? 'no price'} {page.jsonld.hero_offer.currency ?? ''} {page.jsonld.hero_offer.availability ?? ''}</b> : <b>none</b>}{page.jsonld.offers_for_other_products ? <span className="text-slate-500"> ({page.jsonld.offers_for_other_products} offers for other products ignored)</span> : null}</p>}
        <p className="text-xs">Upstream detector read: {String(inv.context?.evidence?.presence ?? '—')} ({String(inv.context?.evidence?.detected_via ?? '—')})</p>
        <p className="text-xs text-slate-500">Promotion: {String(inv.context?.docs_extract?.promotionText ?? '—')}</p>
      </div>
      <div className="space-y-1 text-sm">
        <div className="label">Identity and page</div>
        <p className="text-xs">Identity: <b>{p?.combined ?? '—'}</b>{p && !p.vision_confirmed && p.combined === 'MATCH' && <span className="text-amber-700"> (not confirmed on screenshot)</span>}</p>
        <ul className="list-disc pl-4 text-xs text-slate-600">{(p?.basis ?? []).map((b: string, i: number) => <li key={i}>{b}</li>)}</ul>
        {page && <p className="text-xs">Archived page: <b>{page.page_state.toLowerCase()}</b>{page.blocked_marker && ` ("${page.blocked_marker}")`} · {page.text_chars.toLocaleString()} chars{page.url && <> · <a className="text-brand hover:underline" href={page.url} target="_blank" rel="noreferrer">open</a></>}</p>}
        {page?.oos_phrases_found?.length > 0 && <p className="text-xs text-slate-600">Page text: {page.oos_phrases_found.map((f: any) => `"…${f.snippet.slice(40, 140)}…"`).join(' ')}</p>}
        {!page && d?.evidence_path !== 'VISION' && <p className="text-xs text-slate-500">Archived page not read.</p>}
      </div>
    </div>
  );
}
const findAvailability = (inv: any) => inv.decision?.availability ?? null;

function ScoreBars({ score }: { score: any }) {
  return (
    <div className="rounded-lg border border-slate-200 p-3">
      <div className="label mb-2">Evidence score {score.score}/100{score.capped_at != null && <span className="ml-1 normal-case text-amber-700">(capped at {score.capped_at}: no screenshot analysis)</span>}</div>
      <div className="space-y-1">
        {score.signals.filter((x: any) => x.max > 0).map((x: any) => (
          <div key={x.name} className="grid grid-cols-[9rem_1fr_3rem] items-center gap-2 text-xs">
            <span className="text-slate-600">{x.name.replace(/_/g, ' ')}</span>
            <div className="h-1.5 rounded bg-slate-100"><div className="h-1.5 rounded bg-brand" style={{ width: `${(x.points / x.max) * 100}%` }} title={x.note} /></div>
            <span className="text-right font-mono">{x.points}/{x.max}</span>
          </div>))}
        {score.contradictions > 0 && <p className="text-xs text-rose-700">−{score.contradictions * 20} for {score.contradictions} contradiction(s)</p>}
      </div>
    </div>
  );
}

function Reinvestigation({ re }: { re: any }) {
  return (
    <div className="rounded-lg border border-sky/40 bg-sky/5 p-3 text-xs">
      <div className="label mb-1">Second-stage investigation</div>
      <p className="text-slate-600">Stage 1: {classLabel(re.stage1.classification)} / {rc(re.stage1.root_cause)} — {re.stage1.reason}</p>
      <ul className="mt-1 space-y-0.5">{re.steps.map((s: any, i: number) => <li key={i}><span className="font-mono">{s.question}</span> → {s.action}: <span className="text-slate-600">{s.result}</span></li>)}</ul>
      {re.unresolvable?.length > 0 && <p className="mt-1 text-amber-800">Not resolvable by AI: {re.unresolvable.join(', ')} (needs an engineer-approved rule).</p>}
    </div>
  );
}

function HubAction({ inv, engineer, onChange }: { inv: any; engineer: string; onChange: () => void }) {
  const a = inv.hub_action;
  const [busy, setBusy] = useState(false), [err, setErr] = useState<string | null>(null), [events, setEvents] = useState<any[]>([]);
  useEffect(() => { if (a) api<any[]>(`/api/hub-actions/${a.id}/events`).then(setEvents).catch(() => setEvents([])); }, [a?.id, a?.status]);
  if (!inv.decision) return <p className="text-sm text-slate-500">No decision yet.</p>;
  if (!a) return <p className="text-sm text-slate-600">{inv.decision.classification === 'NEEDS_MANUAL_REVIEW' ? 'Manual review: the anomaly is not changed in Anomaly Hub. It stays in the review queue.' : 'No action prepared.'}</p>;
  const LABEL: Record<string, string> = { RECOMMENDED: 'Recommended (shadow mode, nothing sent)', PENDING_APPROVAL: 'Pending engineer approval', QUEUED: 'Queued for submission', SUBMITTING: 'Submitting…', CONFIRMED: a.verdict === 'false_positive' ? 'Marked false positive in Anomaly Hub (confirmed)' : 'Marked true anomaly in Anomaly Hub (confirmed)', FAILED: 'Update failed', SKIPPED: 'Skipped', REJECTED: 'Rejected by engineer' };
  const act = async (path: string, body: any) => { setBusy(true); setErr(null); try { await api(`/api/hub-actions/${a.id}/${path}`, { method: 'POST', json: body }); onChange(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } };
  return (
    <div className="space-y-2 text-sm">
      <ErrorBox error={err} />
      <p><b>{LABEL[a.status] ?? a.status}</b> · verdict <span className="font-mono">{a.verdict}</span> · score {a.confidence_score} · {a.eligibility?.toLowerCase()}</p>
      <p className="rounded bg-slate-50 p-2 font-mono text-[11px] text-slate-600">{a.reason}</p>
      {a.last_error && <p className="text-xs text-rose-700">{a.last_error}</p>}
      {a.hub_response_json && a.status === 'CONFIRMED' && <p className="text-xs text-emerald-700">Hub response: {a.hub_response_json.slice(0, 300)}</p>}
      {['PENDING_APPROVAL', 'FAILED'].includes(a.status) && (
        <div className="flex gap-2">
          <button className="btn-primary" disabled={busy || !engineer.trim()} onClick={() => act('approve', { engineer })}>Approve and submit</button>
          <button className="btn-ghost" disabled={busy || !engineer.trim()} onClick={() => { const note = prompt('Reason for rejecting this action?'); if (note) act('reject', { engineer, note }); }}>Reject</button>
        </div>)}
      {events.length > 0 && <ul className="text-xs text-slate-500">{events.map((e) => <li key={e.id}>{e.at.slice(0, 19).replace('T', ' ')} · {e.event} · {e.actor}</li>)}</ul>}
    </div>
  );
}

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Scatter, ComposedChart, Tooltip, XAxis, YAxis } from 'recharts';
import { TransformComponent, TransformWrapper } from 'react-zoom-pan-pinch';
import { api } from '../api';
import { ClassBadge, ConfBadge, ErrorBox, Field, Section, StatusPill, classLabel, day, rc } from '../components/ui';

const ROLE_LABEL: Record<string, string> = { A_previous_success: 'Previous successful', B_first_anomaly: 'First anomaly', C_latest: 'Latest' };
const AGENT_LABEL: Record<string, string> = { anomaly_investigation: 'Anomaly investigation agent', product_identification: 'Product identification agent', historical_data: 'Historical data agent', screenshot_comparison: 'Screenshot comparison agent', root_cause: 'Root cause analysis agent' };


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
          <h1 className="mt-1 text-2xl">Investigation #{inv.id} {inv.product_name ? `· ${inv.product_name}` : ''}</h1>
          <p className="font-mono text-xs text-slate-500">{inv.sample_key} · pipeline {inv.pipeline_version}</p>
        </div>
        <div className="flex items-center gap-2">
          <StatusPill value={inv.status} />
          <button className="btn-ghost" onClick={async () => { await api(`/api/investigations/${inv.id}/rerun`, { method: 'POST', json: {} }); load(); }} disabled={['QUEUED', 'RUNNING'].includes(inv.status)}>Re-run</button>
        </div>
      </div>
      <ErrorBox error={error ?? (inv.last_error ? `Last error: ${inv.last_error}` : null)} />
      {inv.vision_provider === 'mock' && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          Vision is running on the mock provider, so screenshot findings are inconclusive and the decision falls back to manual review. Add a vision API key on the server to enable analysis.
        </div>
      )}

      <Section letter="A" title="Anomaly information">
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          <Field k="Anomaly ID"><span className="font-mono text-xs">{inv.anomaly_id}</span></Field>
          <Field k="Retailer">{inv.retailer}</Field>
          <Field k="Country">{inv.country}</Field>
          <Field k="ProductNo">{inv.product_no}</Field>
          <Field k="Product URL">{inv.product_url ? <a className="text-brand hover:underline" href={inv.product_url} target="_blank" rel="noreferrer">{inv.product_url.replace(/^https?:\/\//, '').slice(0, 60)}</a> : null}</Field>
          <Field k="Attribute"><span className="font-mono text-xs">{inv.attribute}</span> · {inv.issue_type}</Field>
          <Field k="First detection (this product)">{day(inv.detected_at)}{ctx?.anomaly?.first_seen_at && <span className="text-xs text-slate-500"> · anomaly first seen {day(ctx.anomaly.first_seen_at)}</span>}</Field>
          <Field k="Current extracted value"><span className="font-mono">{inv.current_value ?? 'NULL'}</span></Field>
          <Field k="Value in Hub evidence"><span className="font-mono">{ctx?.evidence?.attribute_value ?? 'NULL'}</span></Field>
          <Field k="Hub verdict / review">{ctx?.anomaly?.verdict ?? '—'} / {inv.hub_review_status ?? 'not reviewed'}</Field>
          <Field k="Upstream detection">{ctx?.evidence?.detected_via ?? '—'}</Field>
          <Field k="docs_json">{ctx?.docs?.docsUrl ? <a className="text-brand hover:underline" href={ctx.docs.docsUrl} target="_blank" rel="noreferrer">open</a> : 'unavailable'}{ctx?.checks?.docs_reextracted_after_crawl && <span className="ml-1 text-xs text-amber-700">(re-extracted later)</span>}</Field>
        </div>
        {ctx?.evidence?.reasoning && <p className="mt-4 rounded-lg bg-slate-50 p-3 text-xs text-slate-600"><span className="font-semibold">Upstream reasoning (input, not ground truth):</span> {String(ctx.evidence.reasoning).slice(0, 600)}</p>}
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

      <Section letter="C" title="Historical data" right={history && <span className="text-xs text-slate-500">{history.window.start} → {history.window.end} · as-of {history.as_of.slice(0, 16).replace('T', ' ')}</span>}>
        {history ? <History h={history} /> : <p className="text-sm text-slate-500">Not available.</p>}
      </Section>

      <Section letter="D" title="Agent investigation results" right={agents && <span className="text-xs text-slate-500">run {agents.run}</span>}>
        <div className="grid gap-3 md:grid-cols-2">
          {agents?.results.map((r: any) => <AgentCard key={r.agent} r={r} />)}
        </div>
      </Section>

      <Section letter="E" title="Final classification">
        {d ? (
          <div className="grid gap-5 lg:grid-cols-2">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-3"><ClassBadge value={d.classification} /><span className="text-sm">Root cause: <b>{rc(d.root_cause)}</b></span><span className="text-sm">Confidence: <ConfBadge value={d.confidence} /></span><span className="font-mono text-xs text-slate-500">rule {d.rule_id}</span></div>
              <p className="text-sm">{d.reason}</p>
              <p className="text-sm"><span className="label mr-1">Recommended action</span>{d.recommended_action}{d.retry_recommended && ' (retry crawl recommended)'}</p>
              <List title="Supporting evidence" items={d.supporting_evidence} />
              <List title="Contradictory evidence" items={d.contradictory_evidence} tone="text-rose-700" />
              <div className="flex flex-wrap gap-1.5">{Object.entries(d.evidence_completeness).map(([k, ok]) => <span key={k} className={`rounded px-1.5 py-0.5 text-[11px] ${ok ? 'bg-emerald-50 text-emerald-800' : 'bg-slate-100 text-slate-500'}`}>{ok ? '✓' : '✗'} {k.replace(/_/g, ' ')}</span>)}</div>
              {validation && <ValidationBox v={validation} />}
            </div>
            <FeedbackForm inv={inv} engineer={engineer} onSaved={load} />
          </div>
        ) : <p className="text-sm text-slate-500">No decision yet.</p>}
      </Section>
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
            <div>Visible value: <b className="font-mono">{f.visible_attribute_value ?? '—'}</b> ({f.attribute_visibility?.toLowerCase()})</div>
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

function AgentCard({ r }: { r: any }) {
  const summary = (() => {
    const o = r.output;
    if (!o) return null;
    switch (r.agent) {
      case 'anomaly_investigation': return `productNo ${o.docs?.productNo ?? '?'} · crawl ${day(o.anchor)} · docs_json ${o.docs_status ?? '—'}`;
      case 'product_identification': return `docs_json ${o.docs_json} · screenshot ${o.vision_B} · combined ${o.combined}`;
      case 'historical_data': return o.stats ? `${o.stats.real_crawls} crawls · ${o.stats.success_pct}% with value · baseline ${o.stats.stable_baseline_value ?? '—'} (${o.stats.baseline_reliability.toLowerCase()})` : 'no history';
      case 'screenshot_comparison': return `${o.provider} · ${o.vision?.verdict} · ${o.shots.filter((s: any) => s.crop_file).length}/3 screenshots`;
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

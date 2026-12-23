import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, getEngineer, qs } from '../api';
import { ClassBadge, ConfBadge, ErrorBox, Kpi, StatusPill, TypeBadge, day, rc, sampleNo, typeLabel } from '../components/ui';

type Summary = any;
const EMPTY = { retailer: '', country: '', attribute: '', issue_type: '', classification: '', root_cause: '', confidence: '', detected_from: '', detected_to: '', upload_id: '' };

export default function Dashboard() {
  const [f, setF] = useState(EMPTY);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [list, setList] = useState<{ total: number; items: any[] }>({ total: 0, items: [] });
  const [meta, setMeta] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const load = useCallback(async () => {
    try {
      const [s, l] = await Promise.all([api<Summary>(`/api/dashboard/summary${qs(f)}`), api<any>(`/api/investigations${qs({ ...f, limit: 200 })}`)]);
      setSummary(s); setList(l); setError(null);
    } catch (e) { setError((e as Error).message); }
  }, [f]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { api('/api/meta').then(setMeta).catch(() => {}); }, []);
  useEffect(() => { if (!summary?.pending) return; const t = setInterval(load, 3000); return () => clearInterval(t); }, [summary?.pending, load]);

  const v = summary?.validation;
  const sel = (k: keyof typeof EMPTY, opts: string[], label: string) => (
    <select className="input" value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} aria-label={label}>
      <option value="">{label}: all</option>{opts.map((o) => <option key={o} value={o}>{k === 'issue_type' ? typeLabel(o) : rc(o)}</option>)}
    </select>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl">Dashboard</h1><p className="text-sm text-slate-500">Investigated Anomaly Hub samples. Hub action mode: <b>{summary?.hub_actions?.mode ?? '…'}</b>{summary?.hub_actions?.mode === 'SHADOW' && ' (recommendations only; nothing is written to Anomaly Hub)'}.</p></div>
        <div className="flex flex-wrap items-center gap-2">
          <DownloadReport filters={f} total={list.total} />
          <button type="button" className="btn-ghost border-rose-300 text-rose-700 hover:bg-rose-50" onClick={() => setConfirmClear(true)}>Clear old validations</button>
        </div>
      </div>
      {confirmClear && <ClearAllDialog onClose={() => setConfirmClear(false)} onDone={() => { setConfirmClear(false); setF(EMPTY); load(); }} />}
      <ErrorBox error={error} />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 lg:grid-cols-7">
        <Kpi label="Processed" value={summary?.processed} hint={[summary?.out_of_scope ? `${summary.out_of_scope} out of scope` : '', summary?.not_web_retailer ? `${summary.not_web_retailer} not a web retailer (not investigated)` : ''].filter(Boolean).join(' · ') || undefined} />
        <Kpi label="True anomalies" value={summary?.true_anomalies} tone="text-rose-700" />
        <Kpi label="False anomalies" value={summary?.false_anomalies} tone="text-emerald-700" />
        <Kpi label="Manual review" value={summary?.needs_manual_review} tone="text-amber-700" />
        <Kpi label="Auto-eligible" value={summary?.auto_eligible} hint={`${summary?.approval_eligible ?? 0} need approval · ${summary?.resolved_in_stage2 ?? 0} resolved in stage 2`} />
        <Kpi label="Pending" value={summary?.pending} hint={summary?.failed ? `${summary.failed} failed` : undefined} tone="text-brand" />
        <Kpi label="Accuracy vs engineers" value={v?.engineer_agreement_pct != null ? `${v.engineer_agreement_pct}%` : '—'} hint={`${v?.engineer_decided ?? 0} decided of ${v?.engineer_reviewed ?? 0} labelled · Hub-level ${v?.hub_agreement_pct != null ? v.hub_agreement_pct + '%' : '—'} (n=${v?.hub_comparable ?? 0})`} />
      </div>
      {summary?.prefetch?.length > 0 && (
        <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-900">
          {summary.prefetch.map((r: any) => (
            <div key={r.id}>
              Fetching six-month history from Databricks: {r.done} of {r.groups} retailer/attribute groups done{r.current ? ` · now ${r.current}` : ''}.
              {' '}{summary.waiting_for_history} samples wait for their group and start as soon as it is fetched.
            </div>
          ))}
        </div>
      )}
      {summary?.hub_actions && (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
          <Kpi label="Hub: recommended" value={summary.hub_actions.recommended} hint="shadow mode" />
          <Kpi label="Hub: awaiting approval" value={summary.hub_actions.pending_approval} />
          <Kpi label="Hub: queued" value={summary.hub_actions.queued} />
          <Kpi label="Hub: updated (confirmed)" value={summary.hub_actions.confirmed} tone="text-emerald-700" />
          <Kpi label="Hub: failed" value={summary.hub_actions.failed} tone="text-rose-700" hint={summary.hub_actions.skipped ? `${summary.hub_actions.skipped} skipped` : undefined} />
          <Kpi label="Hub: awaiting retry" value={summary.hub_actions.awaiting_retry} />
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2"><UploadPanel onQueued={load} /></div>
        <HubPicker onQueued={load} />
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <Uploads selected={f.upload_id} onSelect={(id) => setF({ ...f, upload_id: id })} refreshKey={summary?.pending} onCleared={load} />
        <div className="card p-5 lg:col-span-2">
          <h2 className="mb-3 text-base">Root causes</h2>
          {summary?.by_root_cause?.length ? (
            <ResponsiveContainer width="100%" height={220}>
              <BarChart data={summary.by_root_cause.map((r: any) => ({ name: rc(r.root_cause), n: r.n }))} layout="vertical" margin={{ left: 40 }}>
                <XAxis type="number" allowDecimals={false} fontSize={12} />
                <YAxis type="category" dataKey="name" width={160} fontSize={12} />
                <Tooltip />
                <Bar dataKey="n" fill="#1F22B2" radius={[0, 4, 4, 0]} />
              </BarChart>
            </ResponsiveContainer>
          ) : <p className="text-sm text-slate-500">No completed investigations yet.</p>}
        </div>
      </div>

      <div className="card">
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 p-4">
          {sel('retailer', summary?.filter_options?.retailers ?? [], 'Retailer')}
          {sel('country', summary?.filter_options?.countries ?? [], 'Country')}
          {sel('attribute', summary?.filter_options?.attributes ?? [], 'Attribute')}
          {sel('issue_type', ['null-issues', 'non-null-issues'], 'Issue type')}
          {sel('classification', meta?.classifications ?? [], 'Classification')}
          {sel('root_cause', meta?.root_causes ?? [], 'Root cause')}
          {sel('confidence', ['HIGH', 'MEDIUM', 'LOW'], 'Confidence')}
          <label className="flex items-center gap-1 text-xs text-slate-500">Detected <input type="date" className="input" value={f.detected_from} onChange={(e) => setF({ ...f, detected_from: e.target.value })} /></label>
          <label className="flex items-center gap-1 text-xs text-slate-500">to <input type="date" className="input" value={f.detected_to} onChange={(e) => setF({ ...f, detected_to: e.target.value })} /></label>
          {f.upload_id && <span className="rounded-full bg-accent/10 px-2 py-1 text-xs font-medium text-ink">Upload #{f.upload_id} <button className="ml-1 text-slate-500" onClick={() => setF({ ...f, upload_id: '' })} aria-label="clear upload filter">×</button></span>}
          <button className="btn-ghost" onClick={() => setF(EMPTY)}>Reset</button>
          <span className="ml-auto text-xs text-slate-500">{list.total} investigations</span>
        </div>
        <div className="overflow-x-auto">
          <table className="data">
            <thead><tr><th title="Serial number within the upload, in file order">ID</th><th>Product</th><th>Retailer</th><th>Attribute</th><th>Type</th><th>Detected</th><th>Value</th><th>Status</th><th>AI classification</th><th>Root cause</th><th>Conf.</th><th>Engineer</th></tr></thead>
            <tbody>
              {list.items.map((r) => (
                <tr key={r.id} className="hover:bg-slate-50">
                  <td className="tabular-nums">
                    <Link className="font-medium text-brand hover:underline" to={`/i/${r.id}`} title={r.upload_id ? `Sample ${sampleNo(r)} of upload #${r.upload_id}` : 'Not from an upload'}>{sampleNo(r)}</Link>
                    {!f.upload_id && r.upload_id && <div className="text-[11px] text-slate-400">upload #{r.upload_id}</div>}
                  </td>
                  <td className="max-w-xs"><div className="truncate font-medium">{r.product_name ?? '—'}</div><div className="text-xs text-slate-500">{r.product_no ?? r.sample_key}</div></td>
                  <td>{r.retailer ?? '—'}</td><td className="font-mono text-xs">{r.attribute ?? '—'}</td><td><TypeBadge value={r.issue_type} /></td><td>{day(r.detected_at)}</td>
                  <td className="font-mono text-xs">{r.current_value ?? 'NULL'}</td>
                  <td><StatusPill value={r.status} />{r.last_error && <div className="mt-1 max-w-[16rem] truncate text-[11px] text-rose-700" title={r.last_error}>{r.last_error}</div>}</td>
                  <td><ClassBadge value={r.classification} /></td><td className="text-xs">{rc(r.root_cause)}</td><td><ConfBadge value={r.confidence} /></td>
                  <td><ClassBadge value={r.engineer_classification} /></td>
                </tr>
              ))}
              {!list.items.length && <tr><td colSpan={12} className="py-8 text-center text-slate-500">No investigations match. Start one above.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function UploadPanel({ onQueued }: { onQueued: () => void }) {
  const [file, setFile] = useState<{ name: string; content: string } | null>(null);
  const [perAnomaly, setPerAnomaly] = useState('');
  const [includeOther, setIncludeOther] = useState(false);
  const [rerun, setRerun] = useState(false);
  const [attrs, setAttrs] = useState<string[]>(['extract.price']);
  useEffect(() => { api<any>('/api/meta').then((m) => setAttrs(m?.scope?.attributes ?? ['extract.price'])).catch(() => {}); }, []);
  const [f, setF] = useState({ filter_attribute: 'all', filter_page_type: 'detail', filter_review: 'any', filter_retailer: '' });
  const setFilter = (k: keyof typeof f, v: string) => { setF((x) => ({ ...x, [k]: v })); setPreview(null); };
  const [preview, setPreview] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const opts = () => ({ samples_per_anomaly: perAnomaly ? Number(perAnomaly) : undefined, include_out_of_scope: includeOther, ...f });

  const pick = async (f: File | undefined) => {
    setPreview(null); setMsg(null); setError(null);
    if (!f) return setFile(null);
    if (f.size > 5 * 1024 * 1024) return setError('File is larger than 5 MB.');
    setFile({ name: f.name, content: await f.text() });
  };
  const doPreview = async () => {
    if (!file) return;
    setBusy(true); setError(null); setMsg(null);
    try { setPreview(await api('/api/uploads/preview', { method: 'POST', json: { filename: file.name, content: file.content, ...opts() } })); }
    catch (e) { setError((e as Error).message); setPreview(null); } finally { setBusy(false); }
  };
  const submit = async () => {
    if (!file) return;
    setBusy(true); setError(null);
    try {
      const r = await api<any>('/api/uploads', { method: 'POST', json: { filename: file.name, content: file.content, uploaded_by: getEngineer(), force: rerun, ...opts() } });
      setMsg(`Upload #${r.id}: queued ${r.samples} samples${r.not_web_retailer ? `; ${r.not_web_retailer} samples without a screenshot ignored as "Not a Web Retailer"` : ''}${r.skipped.length ? `, ${r.skipped.length} anomalies skipped` : ''}. History is fetched per retailer and attribute; each group starts as soon as its history is ready.`);
      setPreview(null); setFile(null); setTimeout(onQueued, 1500);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const ok = preview?.anomalies.filter((a: any) => !a.skipped && !a.error && a.samples_planned > 0) ?? [];
  const over = preview && preview.samples > preview.max_samples;

  return (
    <div className="card space-y-3 p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base">Upload anomaly file</h2>
          <p className="text-xs text-slate-500">CSV, TSV, JSON or a plain list. Any column with anomaly IDs or Anomaly Hub links works; optional <span className="font-mono">occurrence_id</span> and <span className="font-mono">sample</span> columns pick specific samples. Otherwise the latest occurrence's samples are used.</p>
        </div>
      </div>
      <ErrorBox error={error} />
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex-1 min-w-[14rem]"><span className="label block">File</span>
          <input type="file" accept=".csv,.tsv,.txt,.json,text/csv,text/plain,application/json" className="input mt-1 w-full file:mr-3 file:rounded file:border-0 file:bg-ink file:px-2 file:py-1 file:text-white" onChange={(e) => pick(e.target.files?.[0])} />
        </label>
        <label><span className="label block">Samples per anomaly</span>
          <input type="number" min={1} max={100} placeholder="all" className="input mt-1 w-28" value={perAnomaly} onChange={(e) => { setPerAnomaly(e.target.value); setPreview(null); }} />
        </label>
        <label><span className="label block">Attribute</span>
          <select className="input mt-1" value={f.filter_attribute} onChange={(e) => setFilter('filter_attribute', e.target.value)}><option value="all">all supported</option>{attrs.map((a) => <option key={a} value={a}>{a.replace(/^(extract|feedback)\./, '')}</option>)}</select></label>
        <label><span className="label block">Page type</span>
          <select className="input mt-1" value={f.filter_page_type} onChange={(e) => setFilter('filter_page_type', e.target.value)}><option value="detail">detail</option><option value="search">search</option><option value="all">all</option></select></label>
        <label><span className="label block">Hub review</span>
          <select className="input mt-1" value={f.filter_review} onChange={(e) => setFilter('filter_review', e.target.value)}><option value="any">any</option><option value="reviewed">reviewed</option><option value="unreviewed">unreviewed</option></select></label>
        <label><span className="label block">Retailer contains</span>
          <input className="input mt-1 w-36" value={f.filter_retailer} placeholder="any" onChange={(e) => setFilter('filter_retailer', e.target.value)} /></label>
        <label className="flex items-center gap-1.5 pb-2 text-xs text-slate-600"><input type="checkbox" checked={includeOther} onChange={(e) => { setIncludeOther(e.target.checked); setPreview(null); }} /> include unsupported attributes (e.g. imageUrl; context only)</label>
        <button className="btn-ghost" disabled={!file || busy} onClick={doPreview}>{busy && !preview ? 'Checking Anomaly Hub…' : 'Preview'}</button>
      </div>
      {preview && (
        <div className="space-y-2">
          {preview.file?.has_metadata && <p className="text-xs text-slate-500">File: {preview.file.anomalies} anomalies across {preview.file.retailers} retailers · {preview.file.attribute.slice(0, 4).map((x: any) => `${x.value.replace('extract.', '')} ${x.n}`).join(', ')}{preview.file.attribute.length > 4 ? ', …' : ''} · {preview.file.page_type.map((x: any) => `${x.value} ${x.n}`).join(', ')}. <b>{preview.selected} match the filters.</b></p>}
          <p className="text-sm">{preview.rows} rows · {preview.anomalies.length} anomalies · <b>{preview.samples} samples</b> to investigate{preview.not_web_retailer ? <span className="text-violet-800"> · <b>{preview.not_web_retailer} samples have no screenshot</b> ({[...new Set(preview.anomalies.filter((a: any) => a.samples_not_web).map((a: any) => a.retailer))].join(', ')}): not a web retailer, so they are ignored and only listed in the report</span> : null}{over && <span className="text-rose-700"> (over the {preview.max_samples} limit: set samples per anomaly)</span>}</p>
          {preview.warnings.length > 0 && <details className="text-xs text-amber-800"><summary className="cursor-pointer">{preview.warnings.length} warnings</summary><ul className="mt-1 list-disc pl-4">{preview.warnings.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul></details>}
          <div className="max-h-72 overflow-auto rounded-lg border border-slate-200">
            <table className="data">
              <thead className="sticky top-0"><tr><th>Line</th><th>Anomaly</th><th>Retailer</th><th>Attribute</th><th>Issue</th><th>Hub review</th><th>Samples</th><th>Status</th></tr></thead>
              <tbody>{preview.anomalies.map((a: any) => (
                <tr key={a.anomalyId} className={a.error ? 'bg-rose-50/50' : a.skipped ? 'text-slate-400' : a.not_web ? 'bg-violet-50/60' : ''}>
                  <td className="text-xs">{a.lines.join(', ')}</td><td className="font-mono text-xs">{a.anomalyId.slice(0, 8)}</td>
                  <td>{a.retailer ?? '—'}</td><td className="font-mono text-xs">{a.attribute ?? '—'}</td><td className="text-xs">{a.issue_type ?? '—'}</td>
                  <td className="text-xs">{a.review_status ?? '—'}</td><td>{a.samples_planned}{a.samples_available != null && a.samples_available !== a.samples_planned ? <span className="text-xs text-slate-500"> / {a.samples_available}</span> : ''}{a.samples_not_web ? <div className="text-[11px] text-violet-800">{a.samples_not_web} not a web retailer</div> : null}</td>
                  <td className="text-xs">{a.error ? <span className="text-rose-700">{a.error}</span> : a.skipped ? a.skipped
                    : a.not_web ? <span className="font-medium text-violet-800">Not a web retailer: its samples have no screenshot, so it is ignored (not investigated)</span>
                    : a.samples_not_web ? <span>ready · <span className="text-violet-800">{a.samples_not_web} samples without a screenshot ignored</span></span> : 'ready'}</td>
                </tr>))}</tbody>
            </table>
          </div>
          <div className="flex items-center gap-3">
            <button className="btn-primary" disabled={busy || !(preview.samples || preview.not_web_retailer) || over || !getEngineer().trim()} onClick={submit}>Investigate {preview.samples} samples from {ok.length} anomalies</button>
            <label className="flex items-center gap-1.5 text-xs text-slate-600" title="Without this, samples investigated before reuse their earlier result."><input type="checkbox" checked={rerun} onChange={(e) => setRerun(e.target.checked)} /> re-run samples already investigated</label>
            {!getEngineer().trim() && <span className="text-xs text-rose-700">Enter your name in the header first.</span>}
          </div>
        </div>
      )}
      {msg && <p className="text-sm text-emerald-700">{msg}</p>}
    </div>
  );
}

function Uploads({ selected, onSelect, refreshKey, onCleared }: { selected: string; onSelect: (id: string) => void; refreshKey?: number; onCleared: () => void }) {
  const [rows, setRows] = useState<any[]>([]);
  const [tick, setTick] = useState(0);
  const [clearing, setClearing] = useState(false);
  useEffect(() => { api<any[]>('/api/uploads').then(setRows).catch(() => {}); }, [refreshKey, tick]);
  return (
    <div className="card p-5">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-base">Uploads</h2>
        {!clearing && <button type="button" className="text-xs text-rose-700 hover:underline" onClick={() => setClearing(true)}>Clear results…</button>}
      </div>
      {clearing && <ClearPanel selected={selected} onClose={() => setClearing(false)} onDone={() => { setClearing(false); onSelect(''); setTick((t) => t + 1); onCleared(); }} />}
      {rows.length ? (
        <ul className="max-h-64 space-y-2 overflow-auto">
          {rows.map((u) => {
            const pct = u.linked ? Math.round(((u.done + u.failed) / u.linked) * 100) : 0;
            return (
              <li key={u.id}>
                <button type="button" onClick={() => onSelect(selected === String(u.id) ? '' : String(u.id))} className={`w-full rounded-lg border p-2.5 text-left text-sm ${selected === String(u.id) ? 'border-brand bg-brand/5' : 'border-slate-200 hover:bg-slate-50'}`}>
                  <div className="flex justify-between gap-2"><span className="truncate font-medium">#{u.id} {u.filename}</span><span className="shrink-0 text-xs text-slate-500">{u.created_at.slice(0, 16).replace('T', ' ')}</span></div>
                  <div className="mt-0.5 text-xs text-slate-500">{u.uploaded_by} · {u.anomalies} anomalies · {u.linked} samples{u.skipped.length ? ` · ${u.skipped.length} skipped` : ''}</div>
                  <div className="mt-1.5 h-1.5 rounded-full bg-slate-100"><div className="h-1.5 rounded-full bg-accent" style={{ width: `${pct}%` }} /></div>
                  <div className="mt-1 text-xs text-slate-600">{u.pending ? `${u.pending} pending · ` : ''}{u.not_web ? `${u.not_web} not web retailer · ` : ''}{u.true_n ?? 0} true · {u.false_n ?? 0} false · {u.manual_n ?? 0} manual{u.failed ? ` · ${u.failed} failed` : ''}</div>
                </button>
              </li>
            );
          })}
        </ul>
      ) : <p className="text-sm text-slate-500">No uploads yet.</p>}
    </div>
  );
}

function ClearAllDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [keepFeedback, setKeepFeedback] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<any>(null);
  const run = async () => {
    setBusy(true); setError(null);
    try { setDone(await api<any>('/api/data/clear', { method: 'POST', json: { confirm: 'CLEAR', keep_feedback: keepFeedback } })); setTimeout(onDone, 2000); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" role="dialog" aria-modal="true" aria-label="Clear old validations" onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="card w-full max-w-md space-y-3 p-5">
        <h2 className="text-base">Clear all old validations?</h2>
        {done ? (
          <p className="text-sm text-emerald-700">Cleared {done.investigations} validations and {done.uploads} uploads{done.feedback ? ` and ${done.feedback} feedback entries` : ''}.
            {done.kept_with_feedback ? ` Kept ${done.kept_with_feedback} with engineer feedback.` : ''}{done.kept_hub_audit ? ` Kept ${done.kept_hub_audit} with Hub writes (audit trail).` : ''} You can upload a new file now.</p>
        ) : (<>
          <ErrorBox error={error} />
          <p className="text-sm text-slate-600">Deletes every validation result, upload, agent output and Hub recommendation, so the next file is validated from scratch. Nothing in Anomaly Hub changes. This can't be undone.</p>
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={keepFeedback} onChange={(e) => setKeepFeedback(e.target.checked)} /> Keep samples that engineers gave feedback on (they're the ground truth for the Accuracy page)</label>
          <p className="text-xs text-slate-500">Samples with a Hub write (queued, submitted or confirmed) are always kept for the audit trail.</p>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
            <button type="button" className="btn-primary bg-rose-700 hover:bg-rose-800" disabled={busy} onClick={run}>{busy ? 'Clearing…' : 'Clear all'}</button>
          </div>
        </>)}
      </div>
    </div>
  );
}

function ClearPanel({ selected, onClose, onDone }: { selected: string; onClose: () => void; onDone: () => void }) {
  const [scope, setScope] = useState<'all' | 'upload'>(selected ? 'upload' : 'all');
  const [keepFeedback, setKeepFeedback] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<any>(null);
  const run = async () => {
    setBusy(true); setError(null);
    try {
      const r = await api<any>('/api/data/clear', { method: 'POST', json: { confirm: 'CLEAR', keep_feedback: keepFeedback, upload_id: scope === 'upload' ? Number(selected) : undefined } });
      setDone(r); setTimeout(onDone, 2500);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  if (done) return (
    <p className="mb-3 rounded-lg bg-emerald-50 p-2.5 text-xs text-emerald-800">Cleared {done.investigations} samples and {done.uploads} uploads{done.feedback ? `, ${done.feedback} feedback entries` : ''}.
      {done.kept_with_feedback ? ` Kept ${done.kept_with_feedback} with engineer feedback.` : ''}{done.kept_hub_audit ? ` Kept ${done.kept_hub_audit} with Hub writes (audit trail).` : ''}</p>
  );
  return (
    <div className="mb-3 space-y-2 rounded-lg border border-rose-200 bg-rose-50/50 p-3 text-sm">
      <ErrorBox error={error} />
      <p className="text-xs text-slate-600">Deletes investigation results, agent outputs and Hub recommendations so the next file is validated from scratch. Nothing in Anomaly Hub changes. This can't be undone.</p>
      <div className="flex flex-col gap-1 text-xs">
        <label className="flex items-center gap-1.5"><input type="radio" checked={scope === 'all'} onChange={() => setScope('all')} /> All results</label>
        <label className={`flex items-center gap-1.5 ${selected ? '' : 'text-slate-400'}`}><input type="radio" disabled={!selected} checked={scope === 'upload'} onChange={() => setScope('upload')} /> Only upload {selected ? `#${selected}` : '(select an upload below first)'}</label>
        <label className="mt-1 flex items-center gap-1.5"><input type="checkbox" checked={keepFeedback} onChange={(e) => setKeepFeedback(e.target.checked)} /> Keep samples with engineer feedback (recommended: they're the accuracy ground truth)</label>
      </div>
      <p className="text-xs text-slate-500">Samples with a Hub write (queued, submitted or confirmed) are always kept for the audit trail.</p>
      <div className="flex gap-2">
        <button type="button" className="btn-primary bg-rose-700 hover:bg-rose-800" disabled={busy} onClick={run}>{busy ? 'Clearing…' : scope === 'upload' ? `Clear upload #${selected}` : 'Clear all results'}</button>
        <button type="button" className="btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
      </div>
    </div>
  );
}

function HubPicker({ onQueued }: { onQueued: () => void }) {
  const [retailer, setRetailer] = useState('');
  const [anoms, setAnoms] = useState<any[] | null>(null);
  const [aid, setAid] = useState('');
  const [occs, setOccs] = useState<any[]>([]);
  const [oid, setOid] = useState('');
  const [idx, setIdx] = useState(0);
  const [limit, setLimit] = useState(20);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadAnoms = async () => {
    setError(null); setAnoms(null); setAid('');
    try {
      const r = await api<any>(`/api/hub/anomalies${qs({ retailer: retailer.trim(), limit: 200 })}`);
      setAnoms(r.items.filter((a: any) => a.attribute.replace(/`/g, '') === 'extract.price'));
    } catch (e) { setError((e as Error).message); setAnoms([]); }
  };
  useEffect(() => {
    if (!aid) return;
    setOccs([]); setOid('');
    api<any[]>(`/api/hub/anomalies/${aid}/occurrences`).then((o) => { setOccs(o); setOid(o[0]?.id ?? ''); }).catch((e) => setError(e.message));
  }, [aid]);
  const occ = occs.find((o) => o.id === oid);

  const run = async (bulk: boolean) => {
    setBusy(true); setError(null); setMsg(null);
    try {
      if (bulk) { const r = await api<any>('/api/anomalies/bulk-investigate', { method: 'POST', json: { anomalyId: aid, occurrenceId: oid, limit } }); setMsg(`Queued ${r.samples} samples.`); }
      else { const r = await api<any>('/api/anomalies/investigate', { method: 'POST', json: { anomalyId: aid, occurrenceId: oid, evidenceIndex: idx } }); setMsg(r.created || r.requeued ? `Queued as #${r.id}.` : `Already investigated as #${r.id}.`); }
      setTimeout(onQueued, 1500);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div className="card space-y-3 p-5">
      <h2 className="text-base">Pick from Anomaly Hub</h2>
      <p className="text-xs text-slate-500">Price anomalies, any retailer. Leave the retailer empty to list the most recent ones.</p>
      <ErrorBox error={error} />
      <div className="flex gap-2">
        <input className="input flex-1" placeholder="Retailer, e.g. Media-Markt-DE" value={retailer} onChange={(e) => setRetailer(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && loadAnoms()} />
        <button className="btn-ghost" onClick={loadAnoms}>Load</button>
      </div>
      {anoms && (
        <select className="input w-full" value={aid} onChange={(e) => setAid(e.target.value)}>
          <option value="">{anoms.length ? `Choose anomaly (${anoms.length})` : 'No price anomalies found'}</option>
          {anoms.map((a) => <option key={a.id} value={a.id}>{a.retailer} · {a.id.slice(0, 8)} · {a.issue_type} · {a.occurrence_count} occ. · {a.review_status ?? 'not reviewed'}</option>)}
        </select>
      )}
      {aid && (
        <select className="input w-full" value={oid} onChange={(e) => setOid(e.target.value)}>
          {occs.map((o) => <option key={o.id} value={o.id}>{o.occurred_at.slice(0, 16).replace('T', ' ')} · {o.samples} samples{o.has_sample_labels ? ' · labelled' : ''}</option>)}
        </select>
      )}
      {occ && (
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <label className="label block">Sample</label>
            <input type="number" min={0} max={occ.samples - 1} className="input w-full" value={idx} onChange={(e) => setIdx(Number(e.target.value))} />
            <button className="btn-primary w-full justify-center" disabled={busy} onClick={() => run(false)}>Investigate sample</button>
          </div>
          <div className="space-y-1.5">
            <label className="label block">Samples (max 50)</label>
            <input type="number" min={1} max={Math.min(50, occ.samples)} className="input w-full" value={limit} onChange={(e) => setLimit(Number(e.target.value))} />
            <button className="btn-ghost w-full justify-center" disabled={busy} onClick={() => run(true)}>Investigate first {Math.min(limit, occ.samples)}</button>
          </div>
        </div>
      )}
      {msg && <p className="text-sm text-emerald-700">{msg}</p>}
    </div>
  );
}

/** Downloads every sample matching the dashboard filters as CSV (built by the server from the stored results). */
function DownloadReport({ filters, total }: { filters: Record<string, string>; total: number }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const download = async () => {
    setBusy(true); setErr(null);
    try {
      const res = await fetch(`/api/report.csv${qs(filters)}`, { headers: { accept: 'text/csv' } });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `HTTP ${res.status}`);
      const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'investigation-report.csv';
      const url = URL.createObjectURL(await res.blob());
      const a = Object.assign(document.createElement('a'), { href: url, download: name });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="flex flex-col items-end">
      <button type="button" className="btn-primary" onClick={download} disabled={busy || !total} title={total ? `All ${total} samples matching the current filters, as CSV` : 'No samples to report'}>
        {busy ? 'Preparing report…' : 'Download report'}
      </button>
      {err && <span className="mt-1 text-xs text-rose-700">Report failed: {err}</span>}
    </div>
  );
}

import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, qs } from '../api';
import { ClassBadge, ConfBadge, ErrorBox, Kpi, StatusPill, day, rc } from '../components/ui';

type Summary = any;
const EMPTY = { retailer: '', country: '', attribute: '', classification: '', root_cause: '', confidence: '', detected_from: '', detected_to: '' };

export default function Dashboard() {
  const [f, setF] = useState(EMPTY);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [list, setList] = useState<{ total: number; items: any[] }>({ total: 0, items: [] });
  const [meta, setMeta] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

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
      <option value="">{label}: all</option>{opts.map((o) => <option key={o} value={o}>{rc(o)}</option>)}
    </select>
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div><h1 className="text-2xl">Dashboard</h1><p className="text-sm text-slate-500">Investigated Anomaly Hub samples. Nothing here writes back to the Hub.</p></div>
      </div>
      <ErrorBox error={error} />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 lg:grid-cols-7">
        <Kpi label="Processed" value={summary?.processed} hint={summary?.out_of_scope ? `${summary.out_of_scope} out of scope` : undefined} />
        <Kpi label="True anomalies" value={summary?.true_anomalies} tone="text-rose-700" />
        <Kpi label="False anomalies" value={summary?.false_anomalies} tone="text-emerald-700" />
        <Kpi label="Manual review" value={summary?.needs_manual_review} tone="text-amber-700" />
        <Kpi label="Loading issues" value={summary?.website_loading_issues} />
        <Kpi label="Pending" value={summary?.pending} hint={summary?.failed ? `${summary.failed} failed` : undefined} tone="text-brand" />
        <Kpi label="Accuracy vs engineers" value={v?.engineer_agreement_pct != null ? `${v.engineer_agreement_pct}%` : '—'} hint={`${v?.engineer_decided ?? 0} decided of ${v?.engineer_reviewed ?? 0} labelled · Hub-level ${v?.hub_agreement_pct != null ? v.hub_agreement_pct + '%' : '—'} (n=${v?.hub_comparable ?? 0})`} />
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <StartInvestigation onQueued={load} />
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
          {sel('classification', meta?.classifications ?? [], 'Classification')}
          {sel('root_cause', meta?.root_causes ?? [], 'Root cause')}
          {sel('confidence', ['HIGH', 'MEDIUM', 'LOW'], 'Confidence')}
          <label className="flex items-center gap-1 text-xs text-slate-500">Detected <input type="date" className="input" value={f.detected_from} onChange={(e) => setF({ ...f, detected_from: e.target.value })} /></label>
          <label className="flex items-center gap-1 text-xs text-slate-500">to <input type="date" className="input" value={f.detected_to} onChange={(e) => setF({ ...f, detected_to: e.target.value })} /></label>
          <button className="btn-ghost" onClick={() => setF(EMPTY)}>Reset</button>
          <span className="ml-auto text-xs text-slate-500">{list.total} investigations</span>
        </div>
        <div className="overflow-x-auto">
          <table className="data">
            <thead><tr><th>#</th><th>Product</th><th>Retailer</th><th>Attribute</th><th>Detected</th><th>Value</th><th>Status</th><th>AI classification</th><th>Root cause</th><th>Conf.</th><th>Engineer</th></tr></thead>
            <tbody>
              {list.items.map((r) => (
                <tr key={r.id} className="hover:bg-slate-50">
                  <td><Link className="font-medium text-brand hover:underline" to={`/i/${r.id}`}>{r.id}</Link></td>
                  <td className="max-w-xs"><div className="truncate font-medium">{r.product_name ?? '—'}</div><div className="text-xs text-slate-500">{r.product_no ?? r.sample_key}</div></td>
                  <td>{r.retailer ?? '—'}</td><td className="font-mono text-xs">{r.attribute ?? '—'}</td><td>{day(r.detected_at)}</td>
                  <td className="font-mono text-xs">{r.current_value ?? 'NULL'}</td>
                  <td><StatusPill value={r.status} />{r.last_error && <div className="mt-1 max-w-[16rem] truncate text-[11px] text-rose-700" title={r.last_error}>{r.last_error}</div>}</td>
                  <td><ClassBadge value={r.classification} /></td><td className="text-xs">{rc(r.root_cause)}</td><td><ConfBadge value={r.confidence} /></td>
                  <td><ClassBadge value={r.engineer_classification} /></td>
                </tr>
              ))}
              {!list.items.length && <tr><td colSpan={11} className="py-8 text-center text-slate-500">No investigations match. Start one above.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function StartInvestigation({ onQueued }: { onQueued: () => void }) {
  const [anoms, setAnoms] = useState<any[] | null>(null);
  const [aid, setAid] = useState('');
  const [occs, setOccs] = useState<any[]>([]);
  const [oid, setOid] = useState('');
  const [idx, setIdx] = useState(0);
  const [limit, setLimit] = useState(20);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<any>('/api/hub/anomalies?retailer=Media-Markt-DE&limit=200')
      .then((r) => setAnoms(r.items.filter((a: any) => a.attribute.replace(/`/g, '') === 'extract.price')))
      .catch((e) => setError(e.message));
  }, []);
  useEffect(() => {
    if (!aid) return;
    setOccs([]); setOid('');
    api<any[]>(`/api/hub/anomalies/${aid}/occurrences`).then((o) => { setOccs(o); setOid(o[0]?.id ?? ''); }).catch((e) => setError(e.message));
  }, [aid]);
  const occ = occs.find((o) => o.id === oid);

  const run = async (bulk: boolean) => {
    setBusy(true); setError(null); setMsg(null);
    try {
      if (bulk) { const r = await api<any>('/api/anomalies/bulk-investigate', { method: 'POST', json: { anomalyId: aid, occurrenceId: oid, limit } }); setMsg(`Queued ${r.samples} samples (history prefetch first).`); }
      else { const r = await api<any>('/api/anomalies/investigate', { method: 'POST', json: { anomalyId: aid, occurrenceId: oid, evidenceIndex: idx } }); setMsg(r.created || r.requeued ? `Queued as #${r.id}.` : `Already investigated as #${r.id}.`); }
      setTimeout(onQueued, 1500);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div className="card space-y-3 p-5">
      <h2 className="text-base">Start an investigation</h2>
      <p className="text-xs text-slate-500">Media-Markt-DE price anomalies from Anomaly Hub (read-only).</p>
      <ErrorBox error={error} />
      <select className="input w-full" value={aid} onChange={(e) => setAid(e.target.value)} disabled={!anoms}>
        <option value="">{anoms ? `Choose anomaly (${anoms.length})` : 'Loading…'}</option>
        {anoms?.map((a) => <option key={a.id} value={a.id}>{a.id.slice(0, 8)} · {a.issue_type} · {a.occurrence_count} occ. · review: {a.review_status ?? 'none'}</option>)}
      </select>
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

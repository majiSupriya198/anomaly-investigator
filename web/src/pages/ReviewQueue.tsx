import { Fragment, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { ClassBadge, ConfBadge, ErrorBox, EvidenceBadge, ReasonBadge, TypeBadge, classLabel, day, na, rc, sampleNo, typeLabel } from '../components/ui';

type SortKey = 'serial_no' | 'retailer' | 'attribute' | 'issue_type' | 'detected_at' | 'classification';
const NONE = '__none__';
const NO_FILTER = { retailer: '', attribute: '', issue_type: '', classification: '' };

// Labelling queue: completed investigations that no engineer has reviewed yet (MVP target: 30–50 price samples).
export default function ReviewQueue() {
  const [todo, setTodo] = useState<any>(null);
  const [done, setDone] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState(NO_FILTER);
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'serial_no', dir: 1 });
  useEffect(() => {
    Promise.all([api<any>('/api/investigations?status=COMPLETED&reviewed=no&limit=500'), api<any>('/api/investigations?status=COMPLETED&reviewed=yes&limit=1')])
      .then(([t, d]) => { setTodo(t); setDone(d); }).catch((e) => setError(e.message));
  }, []);
  const reviewed = done?.total ?? 0;
  const items: any[] = todo?.items ?? [];
  const uploads = new Set(items.map((r) => r.upload_id).filter(Boolean)).size;

  // Filter options come from the rows themselves; missing values are offered as "N/A".
  const options = (k: keyof typeof filter) =>
    [...new Set(items.map((r) => r[k] ?? NONE))].sort((a, b) => (a === NONE ? 1 : b === NONE ? -1 : String(a).localeCompare(String(b))));
  const rows = useMemo(() => {
    const match = (r: any, k: keyof typeof filter) => !filter[k] || (filter[k] === NONE ? r[k] == null || r[k] === '' : r[k] === filter[k]);
    return items.filter((r) => match(r, 'retailer') && match(r, 'attribute') && match(r, 'issue_type') && match(r, 'classification')).sort((a, b) => {
      const key = (r: any) => (sort.key === 'serial_no' ? [r.upload_id ?? -1, sampleNo(r)] : null);
      const ka = key(a), kb = key(b);
      if (ka && kb) return ((kb[0]! - ka[0]!) || (ka[1]! - kb[1]!) * sort.dir) || b.id - a.id; // newest upload first, then 1..N
      const x = a[sort.key], y = b[sort.key];
      if (x == null && y == null) return b.id - a.id;
      if (x == null) return 1;   // missing values last, whatever the direction
      if (y == null) return -1;
      const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
      return c * sort.dir || (a.serial_no ?? Infinity) - (b.serial_no ?? Infinity) || b.id - a.id;
    });
  }, [items, filter, sort]);

  const th = (key: SortKey, label: string, title?: string) => (
    <th title={title} aria-sort={sort.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}>
      <button type="button" className="inline-flex items-center gap-1 font-semibold hover:text-brand" onClick={() => setSort((s) => ({ key, dir: s.key === key ? (s.dir === 1 ? -1 : 1) : 1 }))}>
        {label}<span className="text-[10px] text-slate-400">{sort.key === key ? (sort.dir === 1 ? '▲' : '▼') : '↕'}</span>
      </button>
    </th>
  );
  const sel = (k: keyof typeof filter, label: string) => (
    <select className="input" value={filter[k]} onChange={(e) => setFilter({ ...filter, [k]: e.target.value })} aria-label={label}>
      <option value="">{label}: all</option>
      {options(k).map((o) => <option key={o} value={o}>{o === NONE ? 'N/A' : k === 'issue_type' ? typeLabel(o) : k === 'classification' ? classLabel(o) : o}</option>)}
    </select>
  );

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl">Review queue</h1>
        <p className="text-sm text-slate-500">Label each sample with the correct classification. These labels are the ground truth for the accuracy report.</p>
      </div>
      <ErrorBox error={error} />
      <div className="card p-4">
        <div className="flex items-center justify-between text-sm"><span>{reviewed} labelled · target 30–50 per retailer</span><span className="text-slate-500">{todo?.total ?? 0} waiting</span></div>
        <div className="mt-2 h-2 rounded-full bg-slate-100"><div className="h-2 rounded-full bg-accent" style={{ width: `${Math.min(100, (reviewed / 30) * 100)}%` }} /></div>
      </div>
      <div className="card">
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 p-4">
          {sel('retailer', 'Retailer')}
          {sel('attribute', 'Attribute')}
          {sel('issue_type', 'Issue type')}
          {sel('classification', 'AI classification')}
          {Object.values(filter).some(Boolean) && <button className="btn-ghost" onClick={() => setFilter(NO_FILTER)}>Reset</button>}
          <span className="ml-auto text-xs text-slate-500">{todo ? `${rows.length} of ${items.length} shown` : 'Loading…'}</span>
        </div>
        <div className="overflow-x-auto">
          <table className="data">
            <thead><tr>
              {th('serial_no', 'ID', 'Serial number within the upload, in file order')}<th>Product</th>
              {th('retailer', 'Retailer')}{th('attribute', 'Attribute')}{th('issue_type', 'Issue type')}
              {th('detected_at', 'Detected')}<th>Value</th>{th('classification', 'AI classification')}<th>Root cause</th><th>Conf.</th><th>Hub review</th><th />
            </tr></thead>
            <tbody>
              {rows.map((r: any) => (
                <Fragment key={r.id}>
                <tr className={r.ai_reason || r.explanation ? '!border-b-0' : ''}>
                  <td className="tabular-nums" title={r.upload_id ? `Sample ${sampleNo(r)} of upload #${r.upload_id}` : 'Not from an upload'}>
                    {sampleNo(r)}{uploads > 1 && r.upload_id && <div className="text-[11px] text-slate-400">upload #{r.upload_id}</div>}
                  </td>
                  <td><div className="font-medium">{r.product_name ?? '—'}</div><div className="text-xs text-slate-500">{r.product_no}</div></td>
                  <td className="whitespace-nowrap">{na(r.retailer)}</td>
                  <td className="font-mono text-xs">{na(r.attribute)}</td>
                  <td><TypeBadge value={r.issue_type} /></td>
                  <td>{day(r.detected_at)}</td><td className="font-mono text-xs">{r.current_value ?? 'NULL'}</td>
                  <td><ClassBadge value={r.classification} /></td><td className="text-xs">{rc(r.root_cause)}</td><td><ConfBadge value={r.confidence} /></td>
                  <td className="text-xs">{r.hub_review_status ?? '—'}</td>
                  <td><Link className="btn-primary" to={`/i/${r.id}`}>Review</Link></td>
                </tr>
                {(r.ai_reason || r.explanation) && (
                  <tr>
                    <td className="!pt-0" />
                    <td colSpan={11} className="!pt-0 text-xs text-slate-600">
                      {(r.dom_status || r.screenshot_status) && <p className="mb-1 flex max-w-4xl flex-wrap items-center gap-1.5"><EvidenceBadge value={r.screenshot_status} /><EvidenceBadge value={r.dom_status} />{r.dom_value && <span>JSON-LD <span className="font-mono">{r.dom_value.slice(0, 80)}</span> <span className="text-slate-400">at {r.dom_path}</span></span>}</p>}
                      {r.explanation && <p className="max-w-4xl"><b className="text-slate-700">Why:</b> {r.explanation}</p>}
                      {r.ai_reason && <details className="mt-1 max-w-4xl"><summary className="cursor-pointer text-slate-500">AI-detected reason <ReasonBadge value={r.ai_reason_status} /></summary><p className="mt-1 rounded bg-slate-50 p-2">{r.ai_reason}</p></details>}
                    </td>
                  </tr>
                )}
                </Fragment>
              ))}
              {todo && !items.length && <tr><td colSpan={13} className="py-8 text-center text-slate-500">Nothing waiting. Investigate more samples from the dashboard.</td></tr>}
              {todo && items.length > 0 && !rows.length && <tr><td colSpan={13} className="py-8 text-center text-slate-500">No samples match these filters.</td></tr>}
              {!todo && !error && <tr><td colSpan={13} className="py-8 text-center text-slate-500">Loading…</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

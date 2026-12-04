import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { ClassBadge, ConfBadge, ErrorBox, day, rc } from '../components/ui';

// Labelling queue: completed investigations that no engineer has reviewed yet (MVP target: 30–50 Media-Markt-DE price samples).
export default function ReviewQueue() {
  const [todo, setTodo] = useState<any>(null);
  const [done, setDone] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    Promise.all([api<any>('/api/investigations?status=COMPLETED&reviewed=no&limit=200'), api<any>('/api/investigations?status=COMPLETED&reviewed=yes&limit=1')])
      .then(([t, d]) => { setTodo(t); setDone(d); }).catch((e) => setError(e.message));
  }, []);
  const reviewed = done?.total ?? 0;
  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl">Review queue</h1>
        <p className="text-sm text-slate-500">Label each sample with the correct classification. These labels are the ground truth for the accuracy report.</p>
      </div>
      <ErrorBox error={error} />
      <div className="card p-4">
        <div className="flex items-center justify-between text-sm"><span>{reviewed} labelled · target 30–50</span><span className="text-slate-500">{todo?.total ?? 0} waiting</span></div>
        <div className="mt-2 h-2 rounded-full bg-slate-100"><div className="h-2 rounded-full bg-accent" style={{ width: `${Math.min(100, (reviewed / 30) * 100)}%` }} /></div>
      </div>
      <div className="card overflow-x-auto">
        <table className="data">
          <thead><tr><th>#</th><th>Product</th><th>Detected</th><th>Value</th><th>AI classification</th><th>Root cause</th><th>Conf.</th><th>Hub review</th><th /></tr></thead>
          <tbody>
            {todo?.items.map((r: any) => (
              <tr key={r.id}>
                <td>{r.id}</td>
                <td><div className="font-medium">{r.product_name ?? '—'}</div><div className="text-xs text-slate-500">{r.product_no}</div></td>
                <td>{day(r.detected_at)}</td><td className="font-mono text-xs">{r.current_value ?? 'NULL'}</td>
                <td><ClassBadge value={r.classification} /></td><td className="text-xs">{rc(r.root_cause)}</td><td><ConfBadge value={r.confidence} /></td>
                <td className="text-xs">{r.hub_review_status ?? '—'}</td>
                <td><Link className="btn-primary" to={`/i/${r.id}`}>Review</Link></td>
              </tr>
            ))}
            {todo && !todo.items.length && <tr><td colSpan={9} className="py-8 text-center text-slate-500">Nothing waiting. Investigate more samples from the dashboard.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

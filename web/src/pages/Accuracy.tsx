import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { ClassBadge, ErrorBox, Kpi, rc } from '../components/ui';

const p = (v: number | null | undefined) => (v == null ? '—' : `${v}%`);

export default function Accuracy({ engineer }: { engineer: string }) {
  const [acc, setAcc] = useState<any>(null);
  const [props, setProps] = useState<any[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    Promise.all([api<any>('/api/dashboard/accuracy'), api<any[]>('/api/rule-proposals')]).then(([a, r]) => { setAcc(a); setProps(r); }).catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const review = async (id: number, status: 'APPROVED' | 'REJECTED') => {
    setError(null);
    try { await api(`/api/rule-proposals/${id}/review`, { method: 'POST', json: { status, reviewer: engineer } }); load(); } catch (e) { setError((e as Error).message); }
  };

  return (
    <div className="space-y-6">
      <div><h1 className="text-2xl">Accuracy and feedback</h1><p className="text-sm text-slate-500">AI decisions compared with engineer labels (latest label per sample).</p></div>
      <ErrorBox error={error} />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Kpi label="Agreement (decided)" value={p(acc?.agreement_pct)} hint={`${acc?.decided_reviewed ?? 0} decided · ${acc?.abstained_reviewed ?? 0} manual-review labelled`} />
        <Kpi label="True anomaly precision" value={p(acc?.true_precision_pct)} hint={`n=${acc?.true_decisions_reviewed ?? 0}`} tone="text-rose-700" />
        <Kpi label="False anomaly precision" value={p(acc?.false_precision_pct)} hint={`n=${acc?.false_decisions_reviewed ?? 0}`} tone="text-emerald-700" />
        <Kpi label="Manual review rate" value={p(acc?.manual_review_rate_pct)} hint={`of ${acc?.completed ?? 0} completed`} tone="text-amber-700" />
        <Kpi label="Labelled samples" value={acc?.reviewed ?? '—'} />
      </div>
      <div className="grid gap-6 md:grid-cols-2">
        <Breakdown title="By retailer" rows={acc?.by_retailer} />
        <Breakdown title="By attribute" rows={acc?.by_attribute} />
        <Breakdown title="By evidence path (vision vs archived page)" rows={acc?.by_evidence_path} />
        <Breakdown title="By evidence score" rows={acc?.by_confidence} />
        <div className="card p-5"><h2 className="mb-2 text-base">Most common incorrect classifications</h2>
          {acc?.most_common_incorrect?.length ? <ul className="space-y-1 text-sm">{acc.most_common_incorrect.map((x: any) => <li key={x.pair} className="flex justify-between"><span>{x.pair.split(' → ').map(rc).join(' → ')}</span><b>{x.count}</b></li>)}</ul> : <p className="text-sm text-slate-500">None yet.</p>}
        </div>
      {acc?.incorrect_false_positives?.length > 0 && (
        <div className="card p-5"><h2 className="text-base text-rose-700">Incorrect false positives (AI said false, engineer said true)</h2>
          <table className="data mt-2"><thead><tr><th>Sample</th><th>Retailer</th><th>AI root cause</th><th>Hub action</th></tr></thead>
            <tbody>{acc.incorrect_false_positives.map((r: any) => <tr key={r.sample_key}><td className="font-mono text-xs">{r.sample_key}</td><td>{r.retailer}</td><td>{r.ai_root_cause}</td><td>{r.hub_action_status ?? '—'}</td></tr>)}</tbody></table>
        </div>)}
        <div className="card p-5"><h2 className="mb-2 text-base">Root causes missed by AI</h2>
          {acc?.root_causes_missed?.length ? <ul className="space-y-1 text-sm">{acc.root_causes_missed.map((x: any) => <li key={x.root_cause} className="flex justify-between"><span>{rc(x.root_cause)}</span><b>{x.count}</b></li>)}</ul> : <p className="text-sm text-slate-500">None yet.</p>}
        </div>
      </div>

      <div className="card p-5">
        <h2 className="text-base">Proposed rule changes</h2>
        <p className="mb-3 text-xs text-slate-500">Approval records the decision only. Approved changes are implemented through code review; nothing changes classification automatically.</p>
        <table className="data">
          <thead><tr><th>#</th><th>Target</th><th>Proposal</th><th>Scope</th><th>By</th><th>Status</th><th /></tr></thead>
          <tbody>{props.map((r) => (
            <tr key={r.id}>
              <td>{r.id}</td><td className="text-xs">{rc(r.target)}</td><td className="max-w-md text-sm">{r.description}</td><td className="text-xs">{r.retailer} · {r.attribute}</td><td className="text-xs">{r.proposed_by}</td>
              <td className="text-xs">{r.status.toLowerCase()}{r.reviewed_by && ` by ${r.reviewed_by}`}</td>
              <td className="whitespace-nowrap">{r.status === 'PROPOSED' && <>
                <button className="btn-ghost mr-1" disabled={!engineer || engineer === r.proposed_by} onClick={() => review(r.id, 'APPROVED')}>Approve</button>
                <button className="btn-ghost" disabled={!engineer || engineer === r.proposed_by} onClick={() => review(r.id, 'REJECTED')}>Reject</button></>}</td>
            </tr>))}
            {!props.length && <tr><td colSpan={7} className="py-6 text-center text-slate-500">No proposals.</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="card overflow-x-auto p-5">
        <h2 className="mb-3 text-base">Recent feedback</h2>
        <table className="data">
          <thead><tr><th>Sample</th><th>AI</th><th>Engineer</th><th>AI root cause</th><th>Confirmed root cause</th><th>Reason</th><th>By</th><th>When</th></tr></thead>
          <tbody>{acc?.recent?.map((f: any) => (
            <tr key={f.id} className={f.agrees ? '' : 'bg-rose-50/40'}>
              <td><Link className="text-brand hover:underline" to={`/i/${f.investigation_id}`}>#{f.serial_no ?? f.investigation_id}</Link></td>
              <td><ClassBadge value={f.ai_classification} /></td><td><ClassBadge value={f.engineer_classification} /></td>
              <td className="text-xs">{rc(f.ai_root_cause)}</td><td className="text-xs">{rc(f.engineer_root_cause)}</td>
              <td className="max-w-sm text-xs">{f.reason ?? '—'}</td><td className="text-xs">{f.engineer}</td><td className="text-xs">{f.created_at.slice(0, 16).replace('T', ' ')}</td>
            </tr>))}</tbody>
        </table>
      </div>
    </div>
  );
}

function Breakdown({ title, rows }: { title: string; rows?: any[] }) {
  return (
    <div className="card p-5"><h2 className="mb-2 text-base">{title}</h2>
      {rows?.length ? <table className="data"><thead><tr><th>Group</th><th>Labelled</th><th>Decided</th><th>Agreement</th></tr></thead><tbody>{rows.map((r) => <tr key={r.key}><td>{r.key}</td><td>{r.reviewed}</td><td>{r.decided}</td><td>{p(r.agreement_pct)}</td></tr>)}</tbody></table> : <p className="text-sm text-slate-500">No feedback yet.</p>}
    </div>
  );
}

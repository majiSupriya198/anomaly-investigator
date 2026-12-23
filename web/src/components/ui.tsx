import type { ReactNode } from 'react';

const CLS: Record<string, string> = {
  TRUE_ANOMALY: 'bg-rose-100 text-rose-800 ring-rose-200',
  FALSE_ANOMALY: 'bg-emerald-100 text-emerald-800 ring-emerald-200',
  NEEDS_MANUAL_REVIEW: 'bg-amber-100 text-amber-900 ring-amber-200',
};
const LABEL: Record<string, string> = { TRUE_ANOMALY: 'True anomaly', FALSE_ANOMALY: 'False anomaly', NEEDS_MANUAL_REVIEW: 'Manual review' };
export const classLabel = (c?: string | null) => (c ? LABEL[c] ?? c : '—');

export function ClassBadge({ value }: { value?: string | null }) {
  if (!value) return <span className="text-slate-400">—</span>;
  return <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ${CLS[value] ?? 'bg-slate-100 text-slate-700 ring-slate-200'}`}>{classLabel(value)}</span>;
}

const CONF: Record<string, string> = { HIGH: 'text-emerald-700', MEDIUM: 'text-amber-700', LOW: 'text-rose-700' };
export const ConfBadge = ({ value }: { value?: string | null }) => value ? <span className={`text-xs font-semibold ${CONF[value] ?? ''}`}>{value}</span> : <span className="text-slate-400">—</span>;

const ST: Record<string, string> = { QUEUED: 'bg-slate-100 text-slate-700', RUNNING: 'bg-sky/20 text-brand', COMPLETED: 'bg-brand/10 text-brand', FAILED: 'bg-rose-100 text-rose-800', OUT_OF_SCOPE: 'bg-slate-100 text-slate-500', NOT_WEB_RETAILER: 'bg-violet-100 text-violet-800',
  OK: 'bg-emerald-100 text-emerald-800', PARTIAL: 'bg-amber-100 text-amber-900', INCONCLUSIVE: 'bg-amber-100 text-amber-900' };
const ST_LABEL: Record<string, string> = { NOT_WEB_RETAILER: 'not a web retailer' };
export const StatusPill = ({ value }: { value: string }) => <span className={`whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-semibold ${ST[value] ?? 'bg-slate-100'}`}>{ST_LABEL[value] ?? value.replace(/_/g, ' ').toLowerCase()}</span>;
/** The ID people see: the sample's serial number in its upload (1..N, file order); samples not from an upload keep their database id. */
export const sampleNo = (r: { serial_no?: number | null; id: number }) => r.serial_no ?? r.id;
/** Missing values in tables. */
export const na = (v: unknown) => (v == null || v === '' ? 'N/A' : String(v));

/** Null vs non-null anomalies (Hub issue types null-issues / non-null-issues). */
export const typeLabel = (t?: string | null) => (t === 'null-issues' ? 'Null' : t === 'non-null-issues' ? 'Non-null' : na(t));
export const TypeBadge = ({ value }: { value?: string | null }) => <span title={value ?? undefined} className={`inline-flex whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-semibold ${value === 'null-issues' ? 'bg-indigo-100 text-indigo-800' : 'bg-slate-100 text-slate-700'}`}>{typeLabel(value)}</span>;

const REASON: Record<string, [string, string]> = {
  SUPPORTED: ['Supported by the evidence', 'bg-emerald-100 text-emerald-800'], NOT_SUPPORTED: ['Not supported by the evidence', 'bg-rose-100 text-rose-800'],
  NOT_VERIFIED: ['Not verified', 'bg-amber-100 text-amber-900'], NO_REASON: ['No usable reason', 'bg-slate-100 text-slate-600'],
};
export const ReasonBadge = ({ value }: { value?: string | null }) => (value ? <span className={`inline-flex whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-semibold ${REASON[value]?.[1] ?? 'bg-slate-100'}`}>{REASON[value]?.[0] ?? value}</span> : null);

/** Validation result of one evidence source: "Screenshot Match", "DOM Mismatch"… */
export const EvidenceBadge = ({ value }: { value?: string | null }) => (value ? <span className={`inline-flex whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-semibold ${/ Match$/.test(value) ? 'bg-emerald-100 text-emerald-800' : /Mismatch$/.test(value) ? 'bg-rose-100 text-rose-800' : /Manual|Not Verified/.test(value) ? 'bg-amber-100 text-amber-900' : 'bg-slate-100 text-slate-600'}`}>{value}</span> : null);

export const rc = (v?: string | null) => (v ? v.replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase()) : '—');
export const day = (ts?: string | null) => (ts ? ts.slice(0, 10) : '—');

export function Section({ title, letter, children, right }: { title: string; letter?: string; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="card p-5">
      <div className="mb-4 flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-base">
          {letter && <span className="grid h-6 w-6 place-items-center rounded-md bg-ink text-xs text-white">{letter}</span>}{title}
        </h2>
        {right}
      </div>
      {children}
    </section>
  );
}

export function Field({ k, children }: { k: string; children: ReactNode }) {
  return <div className="min-w-0"><div className="label">{k}</div><div className="mt-0.5 break-words text-sm">{children ?? '—'}</div></div>;
}

export function Kpi({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: string; tone?: string }) {
  return (
    <div className="card p-4">
      <div className="label">{label}</div>
      <div className={`mt-1 text-2xl font-semibold ${tone ?? 'text-ink'}`}>{value ?? '—'}</div>
      {hint && <div className="mt-0.5 text-xs text-slate-500">{hint}</div>}
    </div>
  );
}

export const ErrorBox = ({ error }: { error: string | null }) => error ? <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">{error}</div> : null;

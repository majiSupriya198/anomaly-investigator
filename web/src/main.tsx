import * as React from 'react';
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, NavLink, Route, Routes } from 'react-router-dom';
import './index.css';
import { getEngineer, setEngineer } from './api';
import Dashboard from './pages/Dashboard';
import Investigation from './pages/Investigation';
import ReviewQueue from './pages/ReviewQueue';
import Accuracy from './pages/Accuracy';

function Shell() {
  const [eng, setEng] = useState(getEngineer());
  const link = ({ isActive }: { isActive: boolean }) => `rounded-md px-3 py-1.5 text-sm font-medium ${isActive ? 'bg-white/15 text-white' : 'text-white/75 hover:text-white'}`;
  return (
    <div className="min-h-screen">
      <header className="bg-ink">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-4 px-4 py-3">
          <div className="flex items-center gap-2 text-white">
            <span className="h-2.5 w-2.5 rounded-full bg-accent" />
            <span className="font-semibold">Anomaly investigator</span>
            <ModeBadge />
          </div>
          <nav className="flex gap-1">
            <NavLink to="/" end className={link}>Dashboard</NavLink>
            <NavLink to="/review" className={link}>Review queue</NavLink>
            <NavLink to="/accuracy" className={link}>Accuracy</NavLink>
          </nav>
          <label className="ml-auto flex items-center gap-2 text-xs text-white/75">
            Engineer
            <input className="input w-40 border-white/20 bg-white/10 py-1 text-white placeholder:text-white/40" placeholder="your name" value={eng}
              onChange={(e) => { setEng(e.target.value); setEngineer(e.target.value); }} />
          </label>
        </div>
      </header>
      <main className="mx-auto max-w-7xl px-4 py-6">
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/i/:id" element={<Investigation engineer={eng} />} />
          <Route path="/review" element={<ReviewQueue />} />
          <Route path="/accuracy" element={<Accuracy engineer={eng} />} />
        </Routes>
      </main>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><BrowserRouter><Shell /></BrowserRouter></StrictMode>);

function ModeBadge() {
  const [meta, setMeta] = React.useState<{ m: string; v: string } | null>(null);
  React.useEffect(() => { fetch('/api/meta').then((r) => r.json()).then((d) => setMeta({ m: d.hub_action_mode, v: d.pipeline_version })).catch(() => setMeta(null)); }, []);
  const m = meta?.m ?? null;
  return <span className="rounded bg-white/10 px-1.5 py-0.5 text-[11px] text-white/80">{meta?.v ?? '…'} · Hub {m ? m.toLowerCase() : '…'}{m === 'SHADOW' ? ' (no writes)' : ''}</span>;
}

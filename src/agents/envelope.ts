// Every agent runs inside this envelope: timing, status, notes and errors are recorded so each decision is traceable.
import type { AgentResult, AgentStatus } from '../core/types.js';

export interface AgentRun<I, T> extends AgentResult<T> { input: I }

export async function runAgent<I, T>(
  agent: string,
  input: I,
  fn: (ctx: { notes: string[] }) => Promise<{ status: AgentStatus; data: T | null }>,
): Promise<AgentRun<I, T>> {
  const startedAt = new Date().toISOString();
  const notes: string[] = [];
  try {
    const { status, data } = await fn({ notes });
    return { agent, input, status, data, notes, errors: [], startedAt, finishedAt: new Date().toISOString() };
  } catch (e) {
    return { agent, input, status: 'FAILED', data: null, notes, errors: [(e as Error).message], startedAt, finishedAt: new Date().toISOString() };
  }
}

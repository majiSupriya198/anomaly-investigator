// Feedback analysis: AI vs engineer agreement, precision per class, manual-review rate, breakdowns and common misses.
// Pure function over rows so it is unit-testable.
export interface FeedbackRow { retailer: string | null; attribute: string | null; ai_classification: string | null; ai_root_cause: string | null; engineer_classification: string; engineer_root_cause: string | null }

const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : null);

function group(rows: FeedbackRow[], k: (r: FeedbackRow) => string) {
  const m = new Map<string, FeedbackRow[]>();
  rows.forEach((r) => m.set(k(r), [...(m.get(k(r)) ?? []), r]));
  return [...m].map(([key, rs]) => {
    const d = rs.filter((r) => r.ai_classification === 'TRUE_ANOMALY' || r.ai_classification === 'FALSE_ANOMALY');
    return { key, reviewed: rs.length, decided: d.length, agreement_pct: pct(d.filter((r) => r.ai_classification === r.engineer_classification).length, d.length) };
  });
}

export function accuracyReport(feedback: FeedbackRow[], completed: { classification: string | null }[]) {
  // NEEDS_MANUAL_REVIEW is an abstention: it is neither agreement nor disagreement on the TRUE/FALSE call.
  const decided = feedback.filter((r) => r.ai_classification === 'TRUE_ANOMALY' || r.ai_classification === 'FALSE_ANOMALY');
  const agree = decided.filter((r) => r.ai_classification === r.engineer_classification);
  const aiTrue = feedback.filter((r) => r.ai_classification === 'TRUE_ANOMALY');
  const aiFalse = feedback.filter((r) => r.ai_classification === 'FALSE_ANOMALY');
  const confusion = new Map<string, number>();
  feedback.filter((r) => r.ai_classification !== r.engineer_classification)
    .forEach((r) => { const k = `${r.ai_classification ?? 'NONE'} → ${r.engineer_classification}`; confusion.set(k, (confusion.get(k) ?? 0) + 1); });
  const missed = new Map<string, number>();
  feedback.filter((r) => r.engineer_root_cause && r.engineer_root_cause !== r.ai_root_cause)
    .forEach((r) => missed.set(r.engineer_root_cause!, (missed.get(r.engineer_root_cause!) ?? 0) + 1));
  const manual = completed.filter((c) => c.classification === 'NEEDS_MANUAL_REVIEW').length;
  return {
    reviewed: feedback.length,
    agreement_pct: pct(agree.length, decided.length),
    decided_reviewed: decided.length,
    abstained_reviewed: feedback.length - decided.length,
    true_precision_pct: pct(aiTrue.filter((r) => r.engineer_classification === 'TRUE_ANOMALY').length, aiTrue.length),
    true_decisions_reviewed: aiTrue.length,
    false_precision_pct: pct(aiFalse.filter((r) => r.engineer_classification === 'FALSE_ANOMALY').length, aiFalse.length),
    false_decisions_reviewed: aiFalse.length,
    manual_review_rate_pct: pct(manual, completed.length),
    completed: completed.length,
    by_retailer: group(feedback, (r) => r.retailer ?? '—'),
    by_attribute: group(feedback, (r) => r.attribute ?? '—'),
    by_evidence_path: group(feedback, (r) => String((r as any).evidence_path ?? 'unknown')),   // VISION vs ARCHIVE: where screenshot analysis is missing or struggles
    by_confidence: group(feedback, (r) => { const n = (r as any).ai_confidence_score; return n == null ? 'unscored' : n >= 90 ? '90-100' : n >= 80 ? '80-89' : n >= 60 ? '60-79' : '<60'; }),
    // The costliest error: AI said false positive, engineer says true anomaly. Includes whether it reached the Hub.
    incorrect_false_positives: aiFalse.filter((r) => r.engineer_classification === 'TRUE_ANOMALY').map((r) => ({ sample_key: (r as any).sample_key, retailer: r.retailer, ai_root_cause: r.ai_root_cause, hub_action_status: (r as any).hub_action_status ?? null })),
    most_common_incorrect: [...confusion].map(([pair, count]) => ({ pair, count })).sort((a, b) => b.count - a.count).slice(0, 10),
    root_causes_missed: [...missed].map(([root_cause, count]) => ({ root_cause, count })).sort((a, b) => b.count - a.count).slice(0, 10),
  };
}

/** Hub anomaly-level review as a weak label (one review covers ~20 samples). Kept separate from per-sample feedback. */
export const hubReviewToClass = (s: string | null) => (s === 'true_anomaly' ? 'TRUE_ANOMALY' : s === 'false_positive' ? 'FALSE_ANOMALY' : null);

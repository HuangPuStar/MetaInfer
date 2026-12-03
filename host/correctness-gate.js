/**
 * The wave12 numeric gate: "a fast implementation with wrong numbers" was
 * being recorded as a plain success and flowing into branch tips. This module
 * evaluates a node report's correctness metrics; the runtime tags violating
 * successful nodes with node.correctnessSuspect + a node/correctness_suspect
 * event, and the merge materializer refuses them as parents.
 */

/** Defaults from the wave12 measurements: rel_rms must stay <= 3e-2 and any
 * cosine similarity must reach 0.999 for a numeric result to be trusted. */
export const DEFAULT_CORRECTNESS_GATE = Object.freeze({ relRmsMax: 3e-2, cosMin: 0.999 });

export function correctnessSuspectOfReport(report, gate = {}) {
  if (!report || report.success !== true) return null;
  const relRmsMax = Number.isFinite(gate.relRmsMax) ? gate.relRmsMax : DEFAULT_CORRECTNESS_GATE.relRmsMax;
  const cosMin = Number.isFinite(gate.cosMin) ? gate.cosMin : DEFAULT_CORRECTNESS_GATE.cosMin;
  const violations = [];
  for (const metric of Array.isArray(report.metrics) ? report.metrics : []) {
    const name = String(metric?.name ?? '');
    const raw = String(metric?.value ?? '').trim();
    const match = /[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?/.exec(raw);
    if (!match) continue;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) continue;
    const lower = name.toLowerCase();
    if (lower.includes('rel_rms') && value > relRmsMax) {
      violations.push({ name, value, rule: `rel_rms > ${relRmsMax}` });
    } else if (lower.includes('cos') && !lower.includes('cost') && value < cosMin) {
      violations.push({ name, value, rule: `cos < ${cosMin}` });
    }
  }
  return violations.length > 0 ? violations : null;
}

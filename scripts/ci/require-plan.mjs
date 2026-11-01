// Planning itself is required evidence; skipped jobs are valid only when explicitly unnecessary.
export function requirePlan(planningResult, plan, checksResult, coldResult) {
  if (planningResult !== 'success' || plan?.deferred !== false || typeof plan?.checks !== 'boolean' || typeof plan?.cold !== 'boolean') return false;
  return checksResult === (plan.checks ? 'success' : 'skipped') && coldResult === (plan.cold ? 'success' : 'skipped');
}

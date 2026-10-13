// Planning itself is required evidence; skipped jobs are valid only when explicitly unnecessary.
export function requirePlan(planningResult, plan, checksResult, backupResult) {
  if (planningResult !== 'success' || plan?.deferred !== false || typeof plan?.checks !== 'boolean' || typeof plan?.backup !== 'boolean') return false;
  const accept = (required, result) => result === (required ? 'success' : 'skipped');
  return accept(plan.checks, checksResult) && accept(plan.backup, backupResult);
}

import { parseActionId } from '@/dashboard/actions';
import type { DashboardState } from '@/dashboard/state';

/** Forgets action statuses whose finding or CI group is no longer on the dashboard. */
export function pruneActions(state: DashboardState): void {
  const findingIds = new Set(state.review?.findings.map((finding) => finding.id) ?? []);
  const groupIds = new Set(state.ci?.groups.map((group) => group.id) ?? []);
  for (const id of Object.keys(state.actions)) {
    const action = parseActionId(id);
    const keep =
      action !== null &&
      ((action.kind === 'fix' && findingIds.has(action.findingId)) ||
        ((action.kind === 'ci-fix' || action.kind === 'ci-rerun' || action.kind === 'ci-write' || action.kind === 'ci-release') && groupIds.has(action.groupId)));
    if (!keep) delete state.actions[id];
  }
}

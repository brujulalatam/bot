/** Ids of the checkbox actions Lyzard renders in its dashboard comment. */
export type DashboardAction =
  | { kind: 'fix'; findingId: string }
  | { kind: 'fix-all' }
  | { kind: 'ci-fix'; groupId: string }
  | { kind: 'ci-rerun'; groupId: string }
  | { kind: 'review' };

export function actionId(action: DashboardAction): string {
  switch (action.kind) {
    case 'fix':
      return `fix:${action.findingId}`;
    case 'fix-all':
      return 'fix-all';
    case 'ci-fix':
      return `ci-fix:${action.groupId}`;
    case 'ci-rerun':
      return `ci-rerun:${action.groupId}`;
    case 'review':
      return 'review';
  }
}

export function parseActionId(id: string): DashboardAction | null {
  if (id === 'fix-all') return { kind: 'fix-all' };
  if (id === 'review') return { kind: 'review' };
  const [kind, value] = id.split(':', 2);
  if (!value) return null;
  if (kind === 'fix') return { kind: 'fix', findingId: value };
  if (kind === 'ci-fix') return { kind: 'ci-fix', groupId: value };
  if (kind === 'ci-rerun') return { kind: 'ci-rerun', groupId: value };
  return null;
}

export function checkbox(id: string, label: string): string {
  return `- [ ] ${label} <!-- lyzard:action:${id} -->`;
}

const CHECKBOX_PATTERN = /^\s*[-*] \[([ xX])\] .*?<!-- lyzard:action:([A-Za-z0-9:_-]+) -->/gm;

export function checkedActionIds(body: string): Set<string> {
  const checked = new Set<string>();
  for (const match of body.matchAll(CHECKBOX_PATTERN)) {
    if (match[1] !== ' ' && match[2]) checked.add(match[2]);
  }
  return checked;
}

/** Actions a person just ticked: checked now, unchecked in the previous version of the comment. */
export function newlyCheckedActionIds(before: string, after: string): string[] {
  const previously = checkedActionIds(before);
  return [...checkedActionIds(after)].filter((id) => !previously.has(id));
}

/**
 * Ids of the checkbox actions Lyzard renders in its comments: the dashboard's, and the options of a finding that
 * needs a person (in the dashboard and in the finding's own review thread).
 */
export type DashboardAction =
  | { kind: 'fix'; findingId: string }
  /** Option `option` (from 1) of a finding that only a person can resolve. */
  | { kind: 'option'; findingId: string; option: number }
  /** The change Lyzard prepared for a picked option; `digest` names the exact diff the person read. */
  | { kind: 'apply'; findingId: string; digest: string }
  | { kind: 'fix-all' }
  | { kind: 'ci-fix'; groupId: string }
  /** A code-caused CI failure the analysis gave no edits for: Lyzard writes the fix it suggested. */
  | { kind: 'ci-write'; groupId: string }
  /** A CI failure that needs a version another repository has not released: Lyzard releases it there. */
  | { kind: 'ci-release'; groupId: string }
  | { kind: 'ci-rerun'; groupId: string }
  | { kind: 'review' };

export function actionId(action: DashboardAction): string {
  switch (action.kind) {
    case 'fix':
      return `fix:${action.findingId}`;
    case 'option':
      return `option:${action.findingId}:${action.option}`;
    case 'apply':
      return `apply:${action.findingId}:${action.digest}`;
    case 'fix-all':
      return 'fix-all';
    case 'ci-fix':
      return `ci-fix:${action.groupId}`;
    case 'ci-write':
      return `ci-write:${action.groupId}`;
    case 'ci-release':
      return `ci-release:${action.groupId}`;
    case 'ci-rerun':
      return `ci-rerun:${action.groupId}`;
    case 'review':
      return 'review';
  }
}

const APPLY_ID = /^apply:([a-f0-9]{6,40}):([a-f0-9]{12})$/;
const OPTION_ID = /^option:([a-f0-9]{6,40}):([1-9])$/;

export function parseActionId(id: string): DashboardAction | null {
  if (id === 'fix-all') return { kind: 'fix-all' };
  const option = OPTION_ID.exec(id);
  if (option) return { kind: 'option', findingId: option[1]!, option: Number(option[2]) };
  const apply = APPLY_ID.exec(id);
  if (apply) return { kind: 'apply', findingId: apply[1]!, digest: apply[2]! };
  if (id === 'review') return { kind: 'review' };
  const [kind, value] = id.split(':', 2);
  if (!value) return null;
  if (kind === 'fix') return { kind: 'fix', findingId: value };
  if (kind === 'ci-fix') return { kind: 'ci-fix', groupId: value };
  if (kind === 'ci-write') return { kind: 'ci-write', groupId: value };
  if (kind === 'ci-release') return { kind: 'ci-release', groupId: value };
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

/** An option a person ticked; `ignored` are other options of the same finding ticked in the same edit. */
export interface PickedOption {
  findingId: string;
  option: number;
  ignored: number[];
}

/**
 * The options among ticked action ids, one per finding: only one option of a finding is applied, so when a
 * single edit ticks several, the first one in the comment wins and the others are reported as ignored.
 */
export function pickedOptions(ids: string[]): PickedOption[] {
  const picks = new Map<string, PickedOption>();
  for (const id of ids) {
    const action = parseActionId(id);
    if (action?.kind !== 'option') continue;
    const pick = picks.get(action.findingId);
    if (!pick) picks.set(action.findingId, { findingId: action.findingId, option: action.option, ignored: [] });
    else if (pick.option !== action.option && !pick.ignored.includes(action.option)) pick.ignored.push(action.option);
  }
  return [...picks.values()];
}

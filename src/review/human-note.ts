import { sanitizeModelText, shortSha } from '@/core/text';
import { actionId, checkbox } from '@/dashboard/actions';
import type { ChosenOption, StoredFinding } from '@/dashboard/state';
import type { Messages } from '@/i18n/messages';

/** Where the note is shown: the finding's own review thread, or the pull request conversation (the dashboard). */
export type HumanNotePlace = 'thread' | 'conversation';

/** A pick still "running" after this long belongs to a job that died: the options are offered again. */
export const STALE_OPTION_MS = 30 * 60_000;

/** One line of model text: a list item must not break into paragraphs. */
const oneLine = (text: string): string => sanitizeModelText(text).replace(/\s+/g, ' ').trim();

/**
 * The picked option that keeps the others from being applied: one being applied (unless its job died) or one
 * already pushed. A pick that pushed nothing blocks nothing.
 */
export function blockingChoice(finding: StoredFinding, now = Date.now()): ChosenOption | null {
  const chosen = finding.chosenOption;
  if (!chosen) return null;
  if (chosen.state === 'applied') return chosen;
  if (chosen.state === 'running' && now - Date.parse(chosen.at) < STALE_OPTION_MS) return chosen;
  return null;
}

/**
 * The note under a finding only a person can resolve: why, and the ways to resolve it as checkboxes. Ticking one
 * has Lyzard apply it (people with write access); the comment that does the same is shown as a fallback. Once one
 * is picked it shows checked, and the others are plain text: only one option of a finding is applied. A finding
 * without options gets the question that asks Lyzard for some.
 */
export function renderHumanNote(finding: StoredFinding, m: Messages, mention: string, place: HumanNotePlace, now = Date.now()): string {
  const parts = [`🧑 **${m.humanOnly}:** ${sanitizeModelText(finding.humanOnly ?? '')}`];
  const options = finding.humanOptions ?? [];
  if (options.length === 0) {
    const where = place === 'conversation' ? `${finding.path.replace(/`/g, "'")}:${finding.startLine}` : undefined;
    parts.push('', `<sub>${m.humanOptionsTip.ask(m.askCommand(mention, where))}</sub>`);
    return parts.join('\n');
  }

  const blocking = blockingChoice(finding, now);
  parts.push('', `**${m.humanOptions(options.length)}:**`, '');
  options.forEach((option, index) => {
    const number = index + 1;
    const label = `**${m.optionLabel(number)} · ${oneLine(option.title)}**${option.detail ? `: ${oneLine(option.detail)}` : ''}`;
    if (!blocking) parts.push(checkbox(actionId({ kind: 'option', findingId: finding.id, option: number }), label));
    else parts.push(number === blocking.option ? `- [x] ${label}` : `- ${label}`);
  });

  if (blocking) {
    parts.push('', blocking.state === 'applied' ? m.optionApplied(blocking.option, shortSha(blocking.sha ?? '')) : m.optionRunning(blocking.option));
    return parts.join('\n');
  }
  if (finding.chosenOption) parts.push('', m.optionNotApplied(finding.chosenOption.option));
  const command = m.optionCommand(mention, 1, place === 'conversation' ? finding.id : undefined);
  parts.push('', `<sub>${place === 'thread' ? m.humanOptionsTip.thread(command) : m.humanOptionsTip.conversation(command)}</sub>`);
  return parts.join('\n');
}

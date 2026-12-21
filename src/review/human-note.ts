import { sanitizeModelText } from '@/core/text';
import type { StoredFinding } from '@/dashboard/state';
import type { Messages } from '@/i18n/messages';

/** Where the note is shown: the finding's own review thread, or the pull request conversation (the dashboard). */
export type HumanNotePlace = 'thread' | 'conversation';

/** One line of model text: a list item must not break into paragraphs. */
const oneLine = (text: string): string => sanitizeModelText(text).replace(/\s+/g, ' ').trim();

/**
 * The note under a finding only a person can resolve: why, the ways to resolve it, and the comment that
 * asks Lyzard to apply one. A finding without options gets the question that asks Lyzard for some.
 */
export function renderHumanNote(finding: StoredFinding, m: Messages, mention: string, place: HumanNotePlace): string {
  const parts = [`🧑 **${m.humanOnly}:** ${sanitizeModelText(finding.humanOnly ?? '')}`];
  const options = finding.humanOptions ?? [];
  if (options.length > 0) {
    parts.push('', `**${m.humanOptions(options.length)}:**`, '');
    options.forEach((option, index) => {
      parts.push(`${index + 1}. **${oneLine(option.title)}**${option.detail ? `: ${oneLine(option.detail)}` : ''}`);
    });
    const command = m.optionCommand(mention, 1, place === 'conversation' ? finding.id : undefined);
    parts.push('', `<sub>${place === 'thread' ? m.humanOptionsTip.thread(command) : m.humanOptionsTip.conversation(command)}</sub>`);
  } else {
    const where = place === 'conversation' ? `${finding.path.replace(/`/g, "'")}:${finding.startLine}` : undefined;
    parts.push('', `<sub>${m.humanOptionsTip.ask(m.askCommand(mention, where))}</sub>`);
  }
  return parts.join('\n');
}

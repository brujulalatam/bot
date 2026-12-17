export type Command =
  | { kind: 'help' }
  | { kind: 'review' }
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'fix-ci' }
  | { kind: 'ask'; text: string };

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Drops quoted replies and code so a pasted "@lyzard" inside them does not trigger the bot. */
function stripQuotesAndCode(body: string): string {
  return body
    .replace(/(`{3,})[\s\S]*?\1/g, '')
    .replace(/`[^`\n]*`/g, '')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('>'))
    .join('\n');
}

/**
 * Returns the request addressed to the bot, or null if the comment does not address it. Accepts
 * "@lyzard …" anywhere and, like Gitar, a plain "Lyzard, …" at the start of the comment.
 */
export function extractMention(body: string, names: string[]): string | null {
  const text = stripQuotesAndCode(body).trim();
  const alternatives = names.map(escapeRegExp).join('|');
  const atMention = new RegExp(`(^|[^\\w@/])@(?:${alternatives})(?:\\[bot\\])?(?![\\w-])`, 'i');
  const leading = new RegExp(`^(?:${alternatives})(?![\\w-])[,:]?`, 'i');
  if (!atMention.test(text) && !leading.test(text)) return null;
  return text
    .replace(new RegExp(atMention.source, 'gi'), '$1')
    .replace(leading, '')
    .trim();
}

export function parseCommand(request: string): Command {
  const normalized = request.trim().toLowerCase().replace(/[.!?¡¿]+$/g, '').replace(/\s+/g, ' ');
  if (normalized === '' || normalized === 'help' || normalized === 'ayuda') return { kind: 'help' };
  if (['review', 'review again', 're-review', 'revisá', 'revisa', 'revisar'].includes(normalized)) return { kind: 'review' };
  if (['pause', 'pausa', 'pausar', 'stop'].includes(normalized)) return { kind: 'pause' };
  if (['resume', 'reanudar', 'start', 'unpause'].includes(normalized)) return { kind: 'resume' };
  if (['fix ci', 'fix the ci', 'arreglá el ci', 'arregla el ci', 'arreglar ci'].includes(normalized)) return { kind: 'fix-ci' };
  return { kind: 'ask', text: request.trim() };
}

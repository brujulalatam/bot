export type Command =
  | { kind: 'help' }
  | { kind: 'review' }
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'fix-ci' }
  /** Write the fix the CI analysis suggested for one of its groups (its checkbox runs this). */
  | { kind: 'ci-write'; groupId: string }
  /** Release the version a CI failure needs from another repository (its checkbox runs this). */
  | { kind: 'release'; groupId?: string }
  /** Regenerate package-lock.json for the pull request's package.json changes. */
  | { kind: 'lockfile' }
  /** Apply option `option` (from 1) of a finding that needs a person; `ref` is the finding id, or a prefix of it. */
  | { kind: 'option'; option: number; ref?: string }
  /** Open the pull request of the change prepared for a picked option (its checkbox runs this); `digest` names its exact diff. */
  | { kind: 'apply-change'; findingId: string; digest: string }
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

/**
 * "apply option 2", "option 2 a1b2c3d4", "aplicá la opción 2 a a1b2c3d4": the option number, then optionally
 * a preposition and the finding id. A preposition needs a space after it, so "2 a1b2c3d4" keeps the whole id.
 */
const OPTION_COMMAND =
  /^(?:(?:please|por favor)\s+)?(?:(?:apply|use|aplic[aá]r?|us[aá]r?)\s+)?(?:(?:the|la)\s+)?(?:option|opci[oó]n)\s+#?([1-9])(?:\s+(?:(?:to|for|on|of|in|a|al|de|del|en|para|sobre)\s+)?(?:(?:the\s+)?finding\s+|(?:el\s+)?hallazgo\s+)?#?([0-9a-f]{6,40}))?$/;

export function parseCommand(request: string): Command {
  const normalized = request.trim().toLowerCase().replace(/[.!?¡¿]+$/g, '').replace(/\s+/g, ' ');
  if (normalized === '' || normalized === 'help' || normalized === 'ayuda') return { kind: 'help' };
  if (['review', 'review again', 're-review', 'revisá', 'revisa', 'revisar'].includes(normalized)) return { kind: 'review' };
  if (['pause', 'pausa', 'pausar', 'stop'].includes(normalized)) return { kind: 'pause' };
  if (['resume', 'reanudar', 'start', 'unpause'].includes(normalized)) return { kind: 'resume' };
  if (['fix ci', 'fix the ci', 'arreglá el ci', 'arregla el ci', 'arreglar ci'].includes(normalized)) return { kind: 'fix-ci' };
  const ciWrite = /^write ci fix ([0-9a-f]{8})$/.exec(normalized);
  if (ciWrite) return { kind: 'ci-write', groupId: ciWrite[1]! };
  const release = /^(?:release dependency|public[aá]r? (?:la )?dependencia)(?: ([0-9a-f]{8}))?$/.exec(normalized);
  if (release) return { kind: 'release', ...(release[1] ? { groupId: release[1] } : {}) };
  const applyChange = /^apply change ([0-9a-f]{6,40}) ([0-9a-f]{12})$/.exec(normalized);
  if (applyChange) return { kind: 'apply-change', findingId: applyChange[1]!, digest: applyChange[2]! };
  if (/^(?:update|regenerate|sync|fix|actualiz[aá]r?|regener[aá]r?|arregl[aá]r?)\s+(?:the\s+|el\s+)?(?:lockfile|lock file|package-lock(?:\.json)?)$/.test(normalized)) return { kind: 'lockfile' };
  const option = OPTION_COMMAND.exec(normalized);
  if (option) return { kind: 'option', option: Number(option[1]), ...(option[2] ? { ref: option[2] } : {}) };
  return { kind: 'ask', text: request.trim() };
}

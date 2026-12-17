/** Sets keys in `.env` content, replacing existing lines and appending new ones. */
export function upsertEnvContent(content: string, entries: Record<string, string>): string {
  const lines = content === '' ? [] : content.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const pending = new Map(Object.entries(entries));
  const updated = lines.map((line) => {
    const key = /^([A-Z0-9_]+)=/.exec(line)?.[1];
    if (key && pending.has(key)) {
      const value = pending.get(key)!;
      pending.delete(key);
      return `${key}=${value}`;
    }
    return line;
  });
  for (const [key, value] of pending) updated.push(`${key}=${value}`);
  return `${updated.join('\n')}\n`;
}

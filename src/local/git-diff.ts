export interface LocalDiffFile {
  path: string;
  previousPath: string | null;
  status: 'added' | 'removed' | 'modified' | 'renamed';
  /** Hunks only (from the first "@@"), like the `patch` field GitHub returns. */
  patch: string | null;
}

/** Splits `git diff` output into one entry per file. */
export function splitUnifiedDiff(diff: string): LocalDiffFile[] {
  const files: LocalDiffFile[] = [];
  const chunks = diff.replace(/\r\n/g, '\n').split(/^diff --git /m).slice(1);
  for (const chunk of chunks) {
    const lines = chunk.split('\n');
    const header = /^a\/(.+?) b\/(.+)$/.exec(lines[0] ?? '');
    let oldPath = header?.[1] ?? null;
    let newPath = header?.[2] ?? null;
    let status: LocalDiffFile['status'] = 'modified';
    const hunkStart = lines.findIndex((line) => line.startsWith('@@'));
    const meta = hunkStart === -1 ? lines : lines.slice(0, hunkStart);
    for (const line of meta) {
      if (line.startsWith('new file mode')) status = 'added';
      else if (line.startsWith('deleted file mode')) status = 'removed';
      else if (line.startsWith('rename from ')) {
        oldPath = line.slice('rename from '.length);
        status = 'renamed';
      } else if (line.startsWith('rename to ')) newPath = line.slice('rename to '.length);
      else if (line.startsWith('--- a/')) oldPath = line.slice(6);
      else if (line.startsWith('+++ b/')) newPath = line.slice(6);
    }
    const path = status === 'removed' ? oldPath : newPath;
    if (!path) continue;
    const patch = hunkStart === -1 ? null : lines.slice(hunkStart).join('\n').replace(/\n+$/, '');
    files.push({ path, previousPath: status === 'renamed' ? oldPath : null, status, patch });
  }
  return files;
}

export type SqlResultLabel = {
  resultId: string;
  title: string;
  role: 'final' | 'supporting' | 'discarded';
};

export function sqlResultLabel(parts: unknown[], resultId: string): SqlResultLabel | undefined {
  for (const part of parts) {
    if (part && typeof part === 'object' && 'type' in part && part.type === 'data-sql-result-label' && 'data' in part) {
      const label = part.data as SqlResultLabel;
      if (label.resultId === resultId) return label;
    }
  }
  return undefined;
}

export function sqlResultHeading(title: string, role?: SqlResultLabel['role']) {
  const prefix = role === 'final' ? 'Final result' : role === 'supporting' ? 'Supporting result' : role === 'discarded' ? 'Not used' : '';
  return prefix ? `${prefix}: ${title}` : title;
}

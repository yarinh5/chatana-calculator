// Bounded display-state key for a set of notices. Identifiers and names
// aren't needed in the read-state table. Preserve keys already used for contracts.
export function stableNoticeKey(parts: readonly string[]): string | null {
  if (!parts.length) return null;
  let hash = 2166136261;
  for (const char of [...parts].sort().join(",")) {
    hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  }
  return `${parts.length}-${(hash >>> 0).toString(36)}`;
}

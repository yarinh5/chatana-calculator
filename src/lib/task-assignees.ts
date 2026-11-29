export type TaskAssigneeOption = { id: string; label: string };

type WorkspaceMember = { user_id: string; full_name: string | null; email: string };

/** Build only choices the current actor may identify from the workspace contract. */
export function taskAssigneeOptions(
  userId: string | null,
  ownerId: string | null,
  members: readonly WorkspaceMember[],
  canListMembers: boolean,
): TaskAssigneeOption[] {
  if (!userId || !ownerId) return [];
  const options: TaskAssigneeOption[] = [
    { id: userId, label: userId === ownerId ? "אני · בעל/ת האירוע" : "אני" },
  ];
  if (ownerId !== userId) options.push({ id: ownerId, label: "בעל/ת האירוע" });
  if (!canListMembers) return options;

  const seen = new Set(options.map((option) => option.id));
  for (const member of members) {
    if (!member.user_id || seen.has(member.user_id)) continue;
    seen.add(member.user_id);
    options.push({
      id: member.user_id,
      label: member.full_name?.trim() || member.email || "חבר/ת צוות",
    });
  }
  return options;
}

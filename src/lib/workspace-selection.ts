// The auth listener also needs this key when the workspace layout is no longer mounted.
export const workspaceSelectionKey = (userId: string) => `wb-active-workspace:${userId}`;

export function readWorkspaceSelection(userId: string) {
  try {
    return localStorage.getItem(workspaceSelectionKey(userId));
  } catch {
    // Only null proves there was no saved choice. A failed read must not replace it.
    return undefined;
  }
}

export function rememberWorkspaceSelection(userId: string, eventId: string) {
  try {
    localStorage.setItem(workspaceSelectionKey(userId), eventId);
  } catch {
    // The verified selection is still valid for the current session.
  }
}

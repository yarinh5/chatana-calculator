// The auth listener also needs this key when the workspace layout is no longer mounted.
export const workspaceSelectionKey = (userId: string) => `wb-active-workspace:${userId}`;

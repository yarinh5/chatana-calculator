export const guestListPreferenceKey = "wb-link-guests";

export function prefersGuestList() {
  return localStorage.getItem(guestListPreferenceKey) !== "0";
}

export type GuestCountSource =
  | { status: "manual" | "linked"; invited: number }
  | { status: "loading" | "error" | "permission"; invited: null };

/** A chosen guest-list source must never silently fall back to the manual count. */
export function resolveGuestCountSource({
  preferList,
  canViewList,
  listLoading,
  listError,
  listInvited,
  manualInvited,
}: {
  preferList: boolean;
  canViewList: boolean;
  listLoading: boolean;
  listError: boolean;
  listInvited: number;
  manualInvited: number;
}): GuestCountSource {
  if (!preferList) return { status: "manual", invited: manualInvited };
  if (!canViewList) return { status: "permission", invited: null };
  if (listLoading) return { status: "loading", invited: null };
  if (listError || !Number.isSafeInteger(listInvited) || listInvited < 0) {
    return { status: "error", invited: null };
  }
  if (listInvited === 0) return { status: "manual", invited: manualInvited };
  return { status: "linked", invited: listInvited };
}

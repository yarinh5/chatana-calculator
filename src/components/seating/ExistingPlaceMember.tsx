import { useState } from "react";
import type { GuestMember } from "@/hooks/useGuestMembers";

type Props = {
  group: string;
  members: readonly GuestMember[];
  onAssign: (memberId: string) => void;
};

/** The selected table already includes this place in its occupancy. */
export function ExistingPlaceMember({ group, members, onAssign }: Props) {
  const [choice, setChoice] = useState("");
  const selected = members.some((member) => member.id === choice) ? choice : "";
  if (!members.length) return null;
  return (
    <div className="mt-2 grid min-w-0 gap-2 rounded-lg border border-border bg-background p-2">
      <label className="min-w-0 text-sm font-medium">
        שם למקום קיים
        <select
          aria-label={`שם למקום קיים · ${group}`}
          value={selected}
          onChange={(event) => setChoice(event.target.value)}
          className="mt-1 min-h-11 w-full min-w-0 rounded-lg border border-border bg-background px-2 text-base"
        >
          <option value="">בחרו משתתף מהקבוצה</option>
          {members.map((member) => (
            <option key={member.id} value={member.id}>
              {member.full_name}
            </option>
          ))}
        </select>
      </label>
      <p className="text-xs text-muted-foreground">המקום כבר נספר. תפוסת השולחן תישאר כפי שהיא.</p>
      <button
        type="button"
        onClick={() => selected && onAssign(selected)}
        disabled={!selected}
        className="min-h-11 rounded-lg bg-gold/20 px-3 py-2 text-sm font-semibold ring-1 ring-gold/40 disabled:opacity-40"
      >
        שיוך שם למקום
      </button>
    </div>
  );
}

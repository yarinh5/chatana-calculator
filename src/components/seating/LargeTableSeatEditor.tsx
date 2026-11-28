import { useState, type FormEvent } from "react";

type Props = {
  capacity: number;
  name: string;
  seatNumber: number | null;
  onSave: (seatNumber: string) => void;
};

/** A bounded alternative to enumerating every seat of a large table. */
export function LargeTableSeatEditor({ capacity, name, seatNumber, onSave }: Props) {
  const [draft, setDraft] = useState(seatNumber === null ? "" : String(seatNumber));

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onSave(draft);
  }

  return (
    <form onSubmit={save} className="flex flex-wrap items-end gap-2">
      <label className="text-xs">
        מושב עבור {name}
        <input
          type="number"
          inputMode="numeric"
          min="1"
          max={capacity}
          step="1"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="ללא מושב מסוים"
          className="mt-1 block w-36 rounded border border-border bg-background px-2 py-1 text-sm"
        />
      </label>
      <button type="submit" className="rounded border border-border px-2 py-1 text-xs">
        שמרו מושב
      </button>
    </form>
  );
}

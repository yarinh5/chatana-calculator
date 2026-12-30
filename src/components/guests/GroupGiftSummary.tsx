import { formatGiftAmount, recordedGiftCents } from "@/lib/gifts";

/** A detailed family gift cannot be edited through a single-method field. */
export function GroupGiftSummary({ amount, method }: { amount: number | null; method?: string }) {
  const cents = recordedGiftCents(amount);
  if (cents === "empty") return <>—</>;
  if (cents === "invalid") return <>סכום לבדיקה</>;
  return (
    <div className="min-w-0 tabular-nums [overflow-wrap:anywhere]">
      <strong>{formatGiftAmount(cents / 100)}</strong>
      {method && <div>{method}</div>}
    </div>
  );
}

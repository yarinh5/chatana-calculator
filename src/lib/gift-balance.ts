import type { Database } from "../integrations/supabase/types.ts";
import { canStoreAgorot } from "./agorot.ts";
import { daysUntilWedding } from "./dashboard-overview.ts";

type Row = Database["public"]["Functions"]["get_event_gift_balance"]["Returns"][number];
// Generated RETURNS TABLE types don't describe SQL NULL for the two permission-dependent columns.
type BalanceRow = Omit<Row, "paid_agorot" | "future_payments_agorot"> & {
  paid_agorot: number | null;
  future_payments_agorot: number | null;
};

function amount(value: number) {
  if (!canStoreAgorot(value)) throw new Error("Invalid gift balance amount");
  return value / 100;
}

/** Only movements through the report date. Never substitute forecasts or group gift projections. */
export function giftCashBalance(row: BalanceRow, eventId: string, canViewPayments: boolean) {
  if (!eventId || row.event_id !== eventId || daysUntilWedding(row.as_of, row.as_of) !== 0)
    throw new Error("Invalid gift balance scope");
  const gifts = {
    asOf: row.as_of,
    recorded: amount(row.recorded_agorot),
    received: amount(row.received_agorot),
    pendingChecks: amount(row.pending_checks_agorot),
    futureGifts: amount(row.future_gifts_agorot),
    undated: amount(row.undated_agorot),
  };
  if (
    row.undated_agorot > row.received_agorot ||
    row.received_agorot + row.pending_checks_agorot + row.future_gifts_agorot !==
      row.recorded_agorot
  )
    throw new Error("Gift totals do not reconcile");
  if (!canViewPayments || (row.paid_agorot === null && row.future_payments_agorot === null))
    return { ...gifts, payments: null };
  if (row.paid_agorot === null || row.future_payments_agorot === null)
    throw new Error("Incomplete payment totals");
  const difference = row.received_agorot - row.paid_agorot;
  return {
    ...gifts,
    payments: {
      paid: amount(row.paid_agorot),
      future: amount(row.future_payments_agorot),
      net: Math.sign(difference) * amount(Math.abs(difference)),
    },
  };
}

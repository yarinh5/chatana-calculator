import { useEffect, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import type { Guest } from "@/hooks/useGuests";
import { arrivalCount } from "@/lib/wedding-day";
import { formatGiftAmount, recordedGiftCents } from "@/lib/gifts";

type Props = {
  guests: readonly Guest[] | null;
  filtered: boolean;
  canViewAttendance: boolean;
  canViewGifts: boolean;
};

/** Browser print snapshots must include every match, independent of the screen's row limit. */
export function GuestPrintSheet({ guests, filtered, canViewAttendance, canViewGifts }: Props) {
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    // Also covers Ctrl+P. Browsers can take the snapshot before React's next render.
    const start = () => flushSync(() => setPrinting(true));
    const finish = () => setPrinting(false);
    window.addEventListener("beforeprint", start);
    window.addEventListener("afterprint", finish);
    return () => {
      window.removeEventListener("beforeprint", start);
      window.removeEventListener("afterprint", finish);
    };
  }, []);
  if (!printing) return null;

  return createPortal(
    <section dir="rtl" className="guest-print-sheet">
      <style>{`
        .guest-print-sheet { display: none; }
        @media print {
          @page { size: A4 portrait; margin: 13mm; }
          body > :not(.guest-print-sheet) { display: none !important; }
          .guest-print-sheet { display: block; color: #172827; font-size: 10pt; line-height: 1.35; }
          .guest-print-sheet h1 { font-size: 18pt; font-weight: bold; color: #174a46; }
          .guest-print-sheet p { margin: 1mm 0 5mm; }
          .guest-print-sheet table { border-collapse: collapse; table-layout: fixed; width: 100%; text-align: start; }
          .guest-print-sheet th { text-align: right; color: #174a46; border-block: 1pt solid #174a46; }
          .guest-print-sheet tr { break-inside: avoid; }
          .guest-print-sheet th, .guest-print-sheet td { padding: 1.5mm 1mm; overflow-wrap: anywhere; }
          .guest-print-sheet td { border-bottom: .5pt solid #b8c8c5; }
        }
      `}</style>
      <h1>רשימת מוזמנים</h1>
      {!guests ? (
        <p>הרשימה אינה זמינה להדפסה. חזרו למסך המוזמנים ונסו שוב לאחר הטעינה.</p>
      ) : !guests.length ? (
        <p>אין קבוצות להצגה.</p>
      ) : (
        <>
          <p>
            {filtered ? "לפי הסינון הנוכחי" : "כל הרשימה"} · קבוצות הזמנה {guests.length} · מוזמנים{" "}
            {guests.reduce((sum, g) => sum + g.group_size, 0)}
          </p>
          <table>
            <thead>
              <tr>
                <th style={{ width: "28%" }}>שם הקבוצה</th>
                <th style={{ width: "10%" }}>כמות</th>
                <th>צד</th>
                <th style={{ width: "22%" }}>טלפון</th>
                {canViewAttendance && <th>הגיעו</th>}
                {canViewGifts && <th>מתנה</th>}
              </tr>
            </thead>
            <tbody>
              {guests.map((g) => (
                <tr key={g.id}>
                  <td>{g.full_name}</td>
                  <td>{g.group_size}</td>
                  <td>{g.side || "—"}</td>
                  <td>
                    <bdi dir="ltr">{g.phone || "—"}</bdi>
                  </td>
                  {canViewAttendance && (
                    <td>{g.arrived === null ? "טרם סומן" : arrivalCount(g)}</td>
                  )}
                  {canViewGifts && (
                    <td>
                      <PrintedGift guest={g} />
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>,
    document.body,
  );
}

function PrintedGift({ guest }: { guest: Guest }) {
  const cents = recordedGiftCents(guest.gift_amount);
  if (cents === "empty") return <>—</>;
  if (cents === "invalid") return <>סכום לבדיקה</>;
  return (
    <>
      {formatGiftAmount(cents / 100)}
      {guest.payment_method && <div>{guest.payment_method}</div>}
    </>
  );
}

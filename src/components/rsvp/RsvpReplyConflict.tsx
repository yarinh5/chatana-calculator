import { useState } from "react";
import { Button } from "@/components/ui/button";

export function RsvpSaveUnverified() {
  return (
    <p role="alert" className="rounded-xl border border-gold/40 bg-gold/10 p-3 text-sm">
      לא הצלחנו לוודא שהתשובה נשמרה. כשהחיבור יחזור, לחצו על ״בדיקת השמירה״. הבדיקה לא תשלח את
      התשובה שוב.
    </p>
  );
}

export function RsvpReplyConflict({ onReload }: { onReload: () => Promise<boolean> }) {
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  async function reload() {
    if (loading) return;
    setLoading(true);
    setFailed(false);
    try {
      if (!(await onReload())) setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div role="alert" className="space-y-2 rounded-xl border border-gold/40 bg-gold/10 p-3 text-sm">
      <p>התשובה השתנתה בזמן העריכה. הטיוטה שלכם נשארה בטופס.</p>
      <p>טעינת התשובה העדכנית תחליף את הטיוטה ותאפשר לערוך שוב.</p>
      {failed && <p>הטעינה נכשלה. אפשר לנסות שוב.</p>}
      <Button type="button" variant="outline" onClick={() => void reload()} disabled={loading}>
        {loading ? "טוענים…" : "טעינת התשובה העדכנית"}
      </Button>
    </div>
  );
}

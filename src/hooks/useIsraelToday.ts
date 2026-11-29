import { useEffect, useState } from "react";
import { israelToday } from "@/lib/dashboard-overview";

/** Keep date-only UI calculations aligned with the calendar day in Israel. */
export function useIsraelToday(): string {
  const [today, setToday] = useState(israelToday);

  useEffect(() => {
    const refresh = () => {
      const next = israelToday();
      setToday((current) => (current === next ? current : next));
    };
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    refresh();
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  return today;
}

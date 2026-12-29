import type { HealthActionCode, HealthArea } from "./health-score.ts";

export const AREA_LABELS: Record<HealthArea, string> = {
  budget: "תקציב",
  payments: "תשלומים",
  rsvp: "אישורי הגעה",
  vendors: "ספקים",
  tasks: "משימות",
  seating: "הושבה",
  documents: "מסמכים",
};

export const ACTIONS: Record<HealthActionCode, { label: string; path: string | null }> = {
  REVIEW_BUDGET: { label: "בדקו את התקציב", path: "/dashboard" },
  CLEAR_OVERDUE_PAYMENTS: { label: "טפלו בתשלומים באיחור", path: "/notifications" },
  COLLECT_RSVP: { label: "המשיכו לאסוף אישורי הגעה", path: "/rsvp" },
  CONFIRM_VENDORS: { label: "קדמו סגירת ספקים", path: "/vendors" },
  COMPLETE_OVERDUE_TASKS: { label: "טפלו במשימות באיחור", path: "/tasks" },
  ASSIGN_SEATS: { label: "שבצו את האורחים שאישרו", path: "/seating" },
  COMPLETE_DOCUMENTS: { label: "קשרו חוזים לספקים שנסגרו", path: "/documents" },
  COMPLETE_HEALTH_DATA: { label: "מקורות שמורים נוספים דרושים לציון כולל אמין", path: null },
};

// ── Single source of truth for the commercial model ────────────────────────────
// Two plans only: ניסיון חינם (21 days) and Premium (12 months, ₪99).
// Existing Premium customers may extend by 6 months for ₪39.90.

export const PLAN_CONFIG = {
  trialDays: 21,
  trialExpenseLimit: 5,
  premiumMonths: 12,
  premiumPrice: 99,
  extensionMonths: 6,
  extensionPrice: 39.9,
  currency: "₪",
} as const;

export const PRICE_LABELS = {
  premium: `${PLAN_CONFIG.currency}${PLAN_CONFIG.premiumPrice}`,
  extension: `${PLAN_CONFIG.currency}${PLAN_CONFIG.extensionPrice.toFixed(2)}`,
  trial: `${PLAN_CONFIG.currency}0`,
  launchBadge: "מחיר השקה",
  premiumSubtitle: `גישה מלאה ל-${PLAN_CONFIG.premiumMonths} חודשים`,
  trialSubtitle: `${PLAN_CONFIG.trialDays} ימים`,
  extensionSubtitle: `${PLAN_CONFIG.extensionMonths} חודשים נוספים`,
} as const;

export type SubscriptionStatus =
  "trial_active" | "trial_expired" | "premium_active" | "premium_expired";

export type SubscriptionRow = {
  id: string;
  event_id: string;
  plan: string;
  trial_started_at: string;
  trial_expires_at: string;
  premium_started_at: string | null;
  premium_expires_at: string | null;
};

export type FeatureKey =
  "payments" | "deposits" | "attendance" | "wedding_day_mode" | "unlimited_expenses";

/** Premium-only features. Anything not listed is available during the trial. */
export const PREMIUM_FEATURES: FeatureKey[] = [
  "payments",
  "deposits",
  "attendance",
  "wedding_day_mode",
  "unlimited_expenses",
];

/** Derived from trusted server timestamps — never from local storage. */
export function deriveStatus(
  row: SubscriptionRow | null,
  now: number = Date.now(),
): SubscriptionStatus {
  if (!row) return "trial_expired";
  if (row.plan === "premium") {
    const premiumEnd = row.premium_expires_at ? Date.parse(row.premium_expires_at) : 0;
    return premiumEnd > now ? "premium_active" : "premium_expired";
  }
  return Date.parse(row.trial_expires_at) > now ? "trial_active" : "trial_expired";
}

export function currentExpiry(row: SubscriptionRow | null): string | null {
  if (!row) return null;
  return row.plan === "premium" ? row.premium_expires_at : row.trial_expires_at;
}

export function daysRemaining(iso: string | null, now: number = Date.now()): number {
  if (!iso) return 0;
  return Math.max(0, Math.ceil((Date.parse(iso) - now) / 86400000));
}

/** Next moment when the displayed day count or active status can change. */
export function nextSubscriptionClockTickMs(
  iso: string | null,
  now: number = Date.now(),
): number | null {
  if (!iso) return null;
  const remaining = Date.parse(iso) - now;
  if (!Number.isFinite(remaining) || remaining <= 0) return null;
  // Wake just after the boundary so a timer rounded early cannot preserve stale Math.ceil output.
  return (remaining % 86400000 || 86400000) + 1;
}

export function formatDateHe(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
}

export type UpgradeReason =
  | "expense_limit"
  | "payments"
  | "attendance"
  | "wedding_day_mode"
  | "trial_expired"
  | "premium_expired"
  | "generic";

export const UPGRADE_COPY: Record<UpgradeReason, { title: string; body: string }> = {
  expense_limit: {
    title: `הגעתם למגבלת ${PLAN_CONFIG.trialExpenseLimit} הפריטים`,
    body: `בתקופת הניסיון אפשר לנהל עד ${PLAN_CONFIG.trialExpenseLimit} פריטי הוצאה. שדרגו ל-Premium כדי להוסיף פריטים ללא הגבלה.`,
  },
  payments: {
    title: "ניהול תשלומים זמין ב-Premium",
    body: "עקבו אחר מקדמות, יתרות, תאריכי תשלום והיסטוריית תשלומים במקום אחד.",
  },
  attendance: {
    title: 'מצב "מי הגיע" זמין ב-Premium',
    body: "סימון הגעה בזמן אמת פתוח ללקוחות Premium. ניהול רשימת המוזמנים, מתנות ואמצעי תשלום נשאר זמין בתקופת הניסיון.",
  },
  wedding_day_mode: {
    title: "מצב יום החתונה זמין ב-Premium",
    body: "מסך כניסה מהיר לאירוע עם סימון הגעה בזמן אמת פתוח ללקוחות Premium.",
  },
  trial_expired: {
    title: "תקופת הניסיון הסתיימה 💍",
    body: "כל הנתונים שהזנתם נשמרו. שדרגו ל-Premium כדי להמשיך לנהל את החתונה.",
  },
  premium_expired: {
    title: "תקופת ה-Premium הסתיימה",
    body: `כל המידע שלכם שמור. אפשר להאריך את הגישה ל-${PLAN_CONFIG.extensionMonths} חודשים נוספים.`,
  },
  generic: {
    title: "הפיצ'ר הזה זמין ב-Premium",
    body: "שדרגו ל-Premium ופתחו את כל המערכת.",
  },
};

export function upgradeReasonFromError(message: string): UpgradeReason | null {
  if (message.includes("TRIAL_EXPENSE_LIMIT")) return "expense_limit";
  if (message.includes("PREMIUM_REQUIRED_ATTENDANCE")) return "attendance";
  if (message.includes("PREMIUM_REQUIRED_PAYMENTS") || message.includes("expense_payments"))
    return "payments";
  if (message.includes("trial_expired")) return "trial_expired";
  if (message.includes("premium_expired")) return "premium_expired";
  return null;
}

/** Lightweight analytics — never carries financial or guest data. */
export function trackSubscriptionEvent(name: string, props: Record<string, string | number> = {}) {
  const w = window as unknown as { dataLayer?: unknown[] };
  if (Array.isArray(w.dataLayer)) w.dataLayer.push({ event: name, ...props });
}

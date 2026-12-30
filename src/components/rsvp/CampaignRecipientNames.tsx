import { useMemo, useState } from "react";
import { normalizePhone } from "@/lib/contact-import";
import {
  campaignNameForPhone,
  campaignRecipientReview,
  type CampaignCandidate,
  type CampaignNameEdit,
  type campaignNameChanges,
} from "@/lib/rsvp-campaign";

type Props = {
  recipients: readonly CampaignCandidate[];
  suggestions: ReadonlyMap<string, CampaignNameEdit>;
  onFill: (ids: string[]) => void;
  saved: Record<string, CampaignNameEdit>;
  review: ReturnType<typeof campaignNameChanges>;
  ready: boolean;
  saving: boolean;
  notice: string | null;
  onEdit: (recipient: CampaignCandidate, value: string | null) => void;
  onSave: (guestId?: string) => void;
};

const PAGE_SIZE = 50;

export function CampaignRecipientNames({
  recipients,
  suggestions,
  onFill,
  saved,
  review,
  ready,
  saving,
  notice,
  onEdit,
  onSave,
}: Props) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [attentionOnly, setAttentionOnly] = useState(false);
  const { changes, conflicts, invalid } = review;
  const edited = new Set(changes.map((c) => c.guest_id));
  const issues = conflicts.size + invalid.size;
  const count = changes.length + issues;
  const requiresReview = ({ guestId, phone }: CampaignCandidate) =>
    !campaignNameForPhone(phone, saved[guestId]) ||
    edited.has(guestId) ||
    invalid.has(guestId) ||
    conflicts.has(guestId);
  const searchIds = useMemo(() => {
    if (!query.trim()) return null;
    // Editing a greeting must not remove its own focused search result mid-keystroke.
    const source = recipients.map((recipient) => ({
      ...recipient,
      firstName: campaignNameForPhone(recipient.phone, saved[recipient.guestId]),
    }));
    const { rows } = campaignRecipientReview(source, null, query, "all");
    return new Set(rows.map((r) => r.guestId));
  }, [recipients, saved, query]);
  const filtered = recipients.filter(
    (r) => (!attentionOnly || requiresReview(r)) && (!searchIds || searchIds.has(r.guestId)),
  );
  const last = Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1);
  const current = Math.min(page, last);
  const suggestedIds = filtered.map((r) => r.guestId).filter((id) => suggestions.has(id));
  const disabled = !ready || saving;

  return (
    <details className="min-w-0 rounded-xl border border-border p-3">
      <summary className="cursor-pointer font-semibold">
        שמות פנייה אישיים · {recipients.filter(requiresReview).length} דורשים בדיקה
        {suggestions.size === 1 && " · הצעה אחת מאנשי הקשר"}
        {suggestions.size > 1 && ` · ${suggestions.size} הצעות מאנשי הקשר`}
      </summary>
      <p className="mt-2 text-xs text-muted-foreground">
        שם פרטי שיובא מאיש קשר מופיע כשהמספר תואם. בדקו למי שייך כל מספר לפני השמירה. השמות נשמרים
        לקבוצות שנבחרו באירוע, בנפרד מטיוטת ההודעה.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
        <input
          type="search"
          aria-label="חיפוש שמות פנייה"
          placeholder="שם קבוצה, שם שמור או טלפון"
          className="min-h-11 w-full min-w-0 rounded-lg border border-input bg-background px-3 sm:flex-1"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPage(0);
          }}
        />
        <label className="flex min-h-10 items-center gap-2">
          <input
            type="checkbox"
            checked={attentionOnly}
            onChange={(event) => {
              setAttentionOnly(event.target.checked);
              setPage(0);
            }}
          />
          רק שמות שדורשים בדיקה
        </label>
      </div>
      {suggestedIds.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-secondary/50 p-3">
          <p className="min-w-0 flex-1 basis-48 text-xs leading-relaxed text-muted-foreground">
            המילוי חל על שמות חסרים בכל עמודי התוצאות. בדקו את השמות לפני השמירה לאירוע.
          </p>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onFill(suggestedIds)}
            className="min-h-11 rounded-lg border border-border bg-card px-3 py-2 text-sm font-medium hover:bg-secondary disabled:opacity-50"
          >
            מילוי שמות מאנשי הקשר ({suggestedIds.length})
          </button>
        </div>
      )}
      <p role="status" className="mt-2 text-xs text-muted-foreground">
        {filtered.length
          ? `מוצגות ${filtered.length} מתוך ${recipients.length} קבוצות`
          : "אין קבוצות מתאימות לתצוגה."}
      </p>
      <div key={current} className="mt-2 max-h-72 space-y-2 overflow-y-auto">
        {filtered.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map((recipient) => {
          const { guestId, fullName, phone, firstName } = recipient;
          const prior = campaignNameForPhone(phone, saved[guestId]);
          const suggestion = suggestions.get(guestId)?.first_name;
          const conflict = conflicts.has(guestId);
          const bad = invalid.has(guestId);
          const validPhone = !!normalizePhone(phone ?? "");
          return (
            <div key={guestId} className="rounded-lg bg-secondary/40 p-2 text-xs">
              <span className="break-words font-medium">{fullName || "קבוצת הזמנה ללא שם"}</span>
              {phone && (
                <bdi className="ms-2 text-muted-foreground" dir="ltr">
                  {phone}
                </bdi>
              )}
              {suggestion && (
                <p className="mt-1 break-words text-muted-foreground">
                  הצעה מאנשי הקשר · <bdi className="font-medium text-foreground">{suggestion}</bdi>
                </p>
              )}
              <label className="mt-1 block text-muted-foreground">
                שם פרטי לפנייה
                <input
                  type="text"
                  autoComplete="off"
                  maxLength={40}
                  value={firstName ?? ""}
                  disabled={disabled || !validPhone || conflict}
                  aria-invalid={bad || conflict}
                  onChange={(event) => onEdit(recipient, event.target.value)}
                  onBlur={() => {
                    if (prior && firstName !== prior && !conflict && !bad && !edited.has(guestId))
                      onEdit(recipient, null);
                  }}
                  className="mt-1 min-h-11 w-full rounded-lg border border-input bg-background px-3 text-base text-foreground"
                />
              </label>
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                <span className={conflict || bad ? "text-destructive" : "text-muted-foreground"}>
                  {!validPhone
                    ? "נדרש מספר טלפון תקין לשם פנייה"
                    : conflict
                      ? `הפרטים השתנו. השם השמור כעת הוא ${prior ?? "ללא שם"}. בחרו איזו גרסה לשמור.`
                      : bad
                        ? "הזינו שם תקין, ללא מספרים או סימנים מיוחדים."
                        : edited.has(guestId)
                          ? "שינוי שטרם נשמר"
                          : prior
                            ? "שם שמור למספר הנוכחי"
                            : "טרם נשמר שם למספר הנוכחי"}
                </span>
                <div className="flex flex-wrap gap-2">
                  {(conflict || bad || edited.has(guestId)) && (
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => onEdit(recipient, null)}
                      className="min-h-10 rounded-lg px-2 underline disabled:opacity-40"
                    >
                      {conflict ? "השתמשו בשם השמור" : "ביטול שינוי"}
                    </button>
                  )}
                  {conflict ? (
                    <button
                      type="button"
                      disabled={disabled || !validPhone}
                      onClick={() => onEdit(recipient, firstName ?? "")}
                      className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-40"
                    >
                      המשיכו עם העריכה שלי
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={disabled || !edited.has(guestId)}
                      onClick={() => onSave(guestId)}
                      className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-40"
                    >
                      שמור שם
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
      {last > 0 && (
        <div className="mt-3 flex items-center gap-3 text-xs">
          <button
            type="button"
            disabled={current === 0}
            onClick={() => setPage(current - 1)}
            className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-50"
          >
            הקודם
          </button>
          <span>
            עמוד {current + 1} מתוך {last + 1}
          </span>
          <button
            type="button"
            disabled={current === last}
            onClick={() => setPage(current + 1)}
            className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-50"
          >
            הבא
          </button>
        </div>
      )}
      {notice && (
        <p className="mt-2 text-sm text-destructive" role="alert">
          {notice}
        </p>
      )}
      {issues > 0 && (
        <p role="status" className="mt-2 text-xs text-destructive">
          יש לתקן או לבטל {issues} עריכות לפני שמירה מרוכזת.
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-sm text-xs text-muted-foreground">
          השמירה כוללת את כל השינויים בנמענים שנבחרו, גם בעמודים אחרים ומחוץ לתוצאות החיפוש. לא
          יישלחו הודעות.
        </p>
        <button
          type="button"
          disabled={disabled || !count || issues > 0}
          onClick={() => onSave()}
          className="min-h-11 rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
        >
          {saving ? "שומרים…" : `שמרו את כל השמות (${count})`}
        </button>
      </div>
    </details>
  );
}

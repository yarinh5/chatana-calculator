import { useMemo, useState } from "react";
import { compactPhoneInput } from "@/lib/contact-import";
import {
  CAMPAIGN_PROBLEM_LABELS,
  campaignRecipientReview,
  keepCampaignGroupForPhone,
  manualCampaignChanges,
  type CampaignCandidate,
  type CampaignReviewFilter,
  type RecipientPreview,
} from "@/lib/rsvp-campaign";

const PAGE_SIZE = 25;

type Props = {
  candidates: readonly CampaignCandidate[];
  disabled: boolean;
  nameSearch: { ready: boolean; retry?: () => void };
  retainedFilterLabel?: string;
} & (
  | {
      mode: "manual";
      selected: ReadonlySet<string>;
      importedGuestIds?: readonly string[];
      onToggle: (guestIds: readonly string[], checked: boolean) => void;
    }
  | {
      mode: "review";
      preflight: readonly RecipientPreview[];
      manualSelection?: ReadonlySet<string>;
      onSelectGroups: (ids: readonly string[]) => void;
    }
);

export function RsvpCampaignRecipientList(props: Props) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<CampaignReviewFilter>("all");
  const [page, setPage] = useState(0);
  const preflight = props.mode === "review" ? props.preflight : null;
  // Search also matches a group's independently loaded greeting, even when
  // the message itself has no first-name variable.
  const waitForNames = !props.nameSearch.ready && !!query.trim() && !compactPhoneInput(query);
  const { rows, eligibleIds } = useMemo(
    () => campaignRecipientReview(waitForNames ? [] : props.candidates, preflight, query, filter),
    [props.candidates, preflight, query, filter, waitForNames],
  );
  const pages = Math.ceil(rows.length / PAGE_SIZE);
  const currentPage = Math.min(page, Math.max(0, pages - 1));
  const offset = currentPage * PAGE_SIZE;
  const total = preflight?.length ?? props.candidates.length;
  const changes = props.mode === "manual" ? manualCampaignChanges(rows, props.selected) : null;

  function toggleMatches(checked: boolean) {
    if (props.mode !== "manual" || props.disabled || !changes) return;
    const ids = checked ? changes.add : changes.remove;
    if (!ids.length) return;
    const after = props.selected.size + (checked ? ids.length : -ids.length);
    const imported = props.importedGuestIds && new Set(props.importedGuestIds);
    const outside = checked && imported ? ids.filter((id) => !imported.has(id)).length : 0;
    const count = ids.length === 1 ? "קבוצה אחת" : `${ids.length} קבוצות`;
    const approved = window.confirm(
      [
        checked
          ? `להוסיף לבחירה ${count} מכל עמודי התוצאות?`
          : `להסיר מהבחירה ${count} מכל עמודי התוצאות?`,
        ...(outside ? [`קבוצות שיתווספו מחוץ לייבוא הנוכחי · ${outside}`] : []),
        `מספר הקבוצות לאחר השינוי · ${after}. הבחירה מחוץ לתוצאות תישמר.`,
        ...(props.retainedFilterLabel
          ? [`הסינון ״${props.retainedFilterLabel}״ ימשיך לחול על הבחירה.`]
          : []),
        "רשימת המוזמנים תישאר ללא שינוי. לא יישלחו הודעות.",
      ].join("\n"),
    );
    if (approved) props.onToggle(ids, checked);
  }

  function keepGroup(guestId: string) {
    if (props.mode !== "review" || props.disabled) return;
    const choice = keepCampaignGroupForPhone(props.preflight, guestId);
    if (!choice) return;
    const { chosen, removed } = choice;
    // The review omits selected groups that already replied or were contacted.
    // Resolve only the duplicates named in the confirmation.
    const removedIds = new Set(removed.map((row) => row.guestId));
    const ids = props.manualSelection
      ? [...props.manualSelection].filter((id) => !removedIds.has(id))
      : choice.ids;
    const excluded = removed
      .slice(0, 3)
      .map((row) => row.fullName || "ללא שם")
      .join(", ");
    const extra = removed.length > 3 ? ` ועוד ${removed.length - 3}` : "";
    if (
      !window.confirm(
        [
          `להשאיר למספר \u2066${chosen.normalizedPhone}\u2069 רק את הקבוצה ״${chosen.fullName || "ללא שם"}״?`,
          `הסרה מהטיוטה בלבד — ${excluded}${extra}.`,
          `הקהל יישמר כבחירה ידנית. מספר הקבוצות בטיוטה יהיה ${ids.length}. כל שאר המספרים יישארו בבחירה.`,
          ...(props.retainedFilterLabel
            ? [`הסינון ״${props.retainedFilterLabel}״ ימשיך לחול על הקבוצות שבחרתם.`]
            : []),
          "רשימת המוזמנים תישאר ללא שינוי. לא יישלחו הודעות.",
        ].join("\n"),
      )
    )
      return;
    props.onSelectGroups(ids);
    setQuery("");
    setPage(0);
    setFilter("all");
  }

  return (
    <fieldset className="min-w-0 space-y-3 rounded-xl border border-border bg-card p-3 text-sm">
      <legend className="px-1 font-semibold">
        {props.mode === "manual"
          ? `קבוצות הזמנה שנבחרו: ${props.selected.size}`
          : "בדיקת פרטים לפי קבוצת הזמנה"}
      </legend>
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          type="search"
          aria-label={props.mode === "manual" ? "חיפוש קבוצות לבחירה ידנית" : "חיפוש בנמעני הטיוטה"}
          placeholder="חיפוש לפי שם או טלפון"
          className="min-h-11 min-w-0 flex-1 rounded-xl border border-input bg-background px-3"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPage(0);
          }}
        />
        {props.mode === "review" && (
          <select
            aria-label="סינון לפי תקינות הפרטים"
            className="min-h-11 rounded-xl border border-input bg-background px-3"
            value={filter}
            onChange={(event) => {
              setFilter(event.target.value as CampaignReviewFilter);
              setPage(0);
            }}
          >
            <option value="all">כל הנמענים שנבחרו</option>
            <option value="blocked">דרוש תיקון</option>
            <option value="duplicate">מספרים כפולים</option>
            <option value="eligible">פרטים תקינים</option>
          </select>
        )}
      </div>
      <p role="status" className="text-xs text-muted-foreground">
        {waitForNames ? (
          props.nameSearch.retry ? (
            <>
              לא הצלחנו לעדכן שמות לפנייה. אפשר לחפש לפי טלפון או{" "}
              <button type="button" className="min-h-11 underline" onClick={props.nameSearch.retry}>
                לנסות שוב
              </button>
            </>
          ) : (
            "מעדכנים שמות לפנייה. בינתיים אפשר לחפש לפי טלפון."
          )
        ) : rows.length ? (
          `נמצאו ${rows.length} מתוך ${total} קבוצות`
        ) : total ? (
          "אין קבוצות שתואמות לחיפוש ולסינון."
        ) : (
          "עדיין אין קבוצות הזמנה באירוע."
        )}
      </p>
      {changes && rows.length > 0 && (
        <div className="space-y-2">
          <div className="grid gap-2 sm:grid-cols-2">
            <button
              type="button"
              className="min-h-11 rounded-xl bg-primary px-3 py-2 font-medium text-primary-foreground disabled:opacity-50"
              disabled={props.disabled || !changes.add.length}
              onClick={() => toggleMatches(true)}
            >
              הוספת כל התוצאות לבחירה ({changes.add.length})
            </button>
            <button
              type="button"
              className="min-h-11 rounded-xl border border-border px-3 py-2 font-medium hover:bg-secondary disabled:opacity-50"
              disabled={props.disabled || !changes.remove.length}
              onClick={() => toggleMatches(false)}
            >
              הסרת כל התוצאות מהבחירה ({changes.remove.length})
            </button>
          </div>
          <p className="text-xs text-muted-foreground">
            הפעולה חלה על כל עמודי החיפוש. המספר בסוגריים מציין כמה קבוצות ישתנו.
          </p>
        </div>
      )}
      {rows.length > 0 && (
        <ul key={currentPage} className="max-h-64 divide-y divide-border overflow-y-auto">
          {rows.slice(offset, offset + PAGE_SIZE).map((row) => {
            const identity = (
              <span className="min-w-0 break-words">
                <bdi className="font-medium">{row.fullName || "ללא שם"}</bdi>
                {row.matchedFirstName && (
                  <span className="ms-2 text-xs text-muted-foreground">
                    שם לפנייה · <bdi>{row.matchedFirstName}</bdi>
                  </span>
                )}
                {row.phone && (
                  <bdi dir="ltr" className="ms-2 text-xs text-muted-foreground">
                    {row.phone}
                  </bdi>
                )}
              </span>
            );
            return (
              <li key={row.guestId}>
                {props.mode === "manual" ? (
                  <label className="flex min-h-11 cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={props.selected.has(row.guestId)}
                      disabled={props.disabled}
                      onChange={(event) => props.onToggle([row.guestId], event.target.checked)}
                    />
                    {identity}
                  </label>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 py-2">
                    {identity}
                    {row.problems?.length ? (
                      <span className="text-xs text-destructive">
                        {row.problems
                          .map((problem) => CAMPAIGN_PROBLEM_LABELS[problem])
                          .join(" · ")}
                      </span>
                    ) : (
                      <span className="text-xs text-success">פרטים תקינים לטיוטה</span>
                    )}
                    {row.problems?.includes("duplicate_phone") && (
                      <button
                        type="button"
                        disabled={props.disabled}
                        aria-label={`לבחור בקבוצה זו למספר המשותף · ${row.fullName || "ללא שם"}`}
                        className="min-h-11 rounded-lg border border-border px-3 text-xs font-medium hover:bg-secondary disabled:opacity-50"
                        onClick={() => keepGroup(row.guestId)}
                      >
                        לבחור בקבוצה זו למספר המשותף
                      </button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {pages > 1 && (
        <div className="flex items-center justify-between gap-2 text-xs">
          <button
            type="button"
            disabled={currentPage === 0}
            className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-50"
            onClick={() => setPage(currentPage - 1)}
          >
            הקודם
          </button>
          <span>
            עמוד {currentPage + 1} מתוך {pages}
          </span>
          <button
            type="button"
            disabled={currentPage === pages - 1}
            className="min-h-10 rounded-lg border border-border px-3 disabled:opacity-50"
            onClick={() => setPage(currentPage + 1)}
          >
            הבא
          </button>
        </div>
      )}
      {props.mode === "review" && eligibleIds.length > 0 && (
        <div className="space-y-2 border-t border-border pt-3">
          <p className="text-xs text-muted-foreground">
            החיפוש והסינון משנים את התצוגה בלבד. הכפתור מחליף את הבחירה הידנית בקבוצות עם פרטים
            תקינים מכל עמודי התוצאות הנוכחיות.
            {props.retainedFilterLabel &&
              ` הסינון ״${props.retainedFilterLabel}״ ימשיך לחול עליהן.`}
          </p>
          <button
            type="button"
            disabled={props.disabled}
            className="min-h-11 rounded-lg border border-border px-3 font-medium hover:bg-secondary disabled:opacity-50"
            onClick={() => {
              if (
                !window.confirm(
                  `להחליף את הבחירה הידנית ב־${eligibleIds.length} קבוצות מתוך ${total} הנמענים בטיוטה? שאר הקבוצות יישארו ברשימת המוזמנים. לא יישלחו הודעות.` +
                    (props.retainedFilterLabel
                      ? `\nהסינון ״${props.retainedFilterLabel}״ ימשיך לחול על הקבוצות שבחרתם.`
                      : ""),
                )
              )
                return;
              props.onSelectGroups(eligibleIds);
              setFilter("all");
              setQuery("");
              setPage(0);
            }}
          >
            בחירה ידנית של הקבוצות התקינות בלבד ({eligibleIds.length})
          </button>
        </div>
      )}
    </fieldset>
  );
}

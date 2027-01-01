import { useMemo, useState } from "react";
import type { DraftLeaveGuard } from "@/components/DraftExitGuard";
import { RsvpCampaignDraft } from "@/components/rsvp/RsvpCampaignDraft";
import { useRsvp } from "@/hooks/useRsvp";
import type { CampaignNameEdit } from "@/lib/rsvp-campaign";
import {
  matchImportedRecipients,
  reviewImportedRecipients,
  type ImportedContact,
} from "@/lib/contact-import-request";

export default function ImportedContactCampaign({
  eventId,
  imported,
  greetingHints,
  leaveGuard,
  importWarning,
  onRetrySubscription,
  weddingDate,
  onClose,
}: {
  eventId: string;
  imported: readonly ImportedContact[];
  greetingHints?: ReadonlyMap<string, CampaignNameEdit>;
  leaveGuard: DraftLeaveGuard;
  importWarning: string | null;
  onRetrySubscription?: () => Promise<void>;
  weddingDate: string | null;
  onClose: () => void;
}) {
  const rsvp = useRsvp(eventId);
  const [retained, setRetained] = useState<ReadonlySet<string> | null>(null);
  const scope = useMemo(
    () => (retained ? imported.filter((row) => retained.has(row.guestId)) : imported),
    [imported, retained],
  );
  const ids = useMemo(() => scope.map((row) => row.guestId), [scope]);
  const matched = useMemo(
    () => rsvp.rowsLoadedHere && matchImportedRecipients(scope, rsvp.rows),
    [scope, rsvp.rows, rsvp.rowsLoadedHere],
  );
  const conflict = useMemo(
    () => (rsvp.rowsVerified && !matched ? reviewImportedRecipients(scope, rsvp.rows) : null),
    [matched, scope, rsvp.rows, rsvp.rowsVerified],
  );
  const rows = useMemo(() => {
    if (!matched) return [];
    return retained ? rsvp.rows.filter((row) => retained.has(row.guest_id)) : rsvp.rows;
  }, [matched, retained, rsvp.rows]);
  // Keep edits through background failures, but never expand or silently shrink
  // the initial selection to work around a missing group or changed number.
  return (
    <RsvpCampaignDraft
      leaveGuard={leaveGuard}
      importWarning={importWarning}
      eventId={eventId}
      initialAudience="all"
      importedGuestIds={ids}
      importReview={{
        conflict,
        greetingHints: matched ? greetingHints : undefined,
        restricted: retained !== null,
        keep: setRetained,
      }}
      rows={rows}
      rowsSourceReady={!!matched}
      rowsRefreshing={!!matched && !rsvp.rowsVerified}
      rowsWarning={
        rsvp.rowsVerified && !matched
          ? conflict
            ? `לפחות אחת הקבוצות שנשמרו חסרה או ששיוך מספר הטלפון שלה השתנה. קבוצות חסרות: ${conflict.missing}. מספרים שהשתנו או משויכים לכמה קבוצות: ${conflict.changed}.`
            : "לא ניתן לאמת את קבוצות הייבוא. בדקו את רשימת המוזמנים ונסו שוב."
          : rsvp.loading || rsvp.refreshing
            ? "בודקים את הקבוצות שנשמרו מול רשימת אישורי ההגעה…"
            : undefined
      }
      onRetryRows={rsvp.refresh}
      canEdit={!onRetrySubscription}
      onRetrySubscription={onRetrySubscription}
      canViewGuests
      weddingDate={weddingDate}
      replacingLink={rsvp.replacingLink}
      onIssueLink={rsvp.issueLink}
      onClose={onClose}
    />
  );
}

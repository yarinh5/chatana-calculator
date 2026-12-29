import { useMemo } from "react";
import type { DraftLeaveGuard } from "@/components/DraftExitGuard";
import { RsvpCampaignDraft } from "@/components/rsvp/RsvpCampaignDraft";
import { useRsvp } from "@/hooks/useRsvp";
import { matchImportedRecipients, type ImportedContact } from "@/lib/contact-import-request";

export default function ImportedContactCampaign({
  eventId,
  imported,
  leaveGuard,
  importWarning,
  onRetrySubscription,
  weddingDate,
  onClose,
}: {
  eventId: string;
  imported: readonly ImportedContact[];
  leaveGuard: DraftLeaveGuard;
  importWarning: string | null;
  onRetrySubscription?: () => Promise<void>;
  weddingDate: string | null;
  onClose: () => void;
}) {
  const rsvp = useRsvp(eventId);
  const ids = useMemo(() => imported.map((row) => row.guestId), [imported]);
  const matched = useMemo(
    () => matchImportedRecipients(imported, rsvp.rows),
    [imported, rsvp.rows],
  );
  const verified = rsvp.rowsVerified && !!matched;
  // Keep edits through background failures, but never expand or silently shrink
  // the initial selection to work around a missing group or changed number.
  return (
    <RsvpCampaignDraft
      leaveGuard={leaveGuard}
      importWarning={importWarning}
      eventId={eventId}
      initialAudience="all"
      importedGuestIds={ids}
      rows={verified ? rsvp.rows : []}
      rowsSourceReady={verified}
      rowsWarning={
        rsvp.rowsVerified && !matched
          ? "אחת הקבוצות שנשמרו חסרה או שמספר הטלפון שלה השתנה. בדקו את המוזמנים לפני המשך הכנת ההודעה."
          : rsvp.loading || rsvp.refreshing
            ? "בודקים את הקבוצות שנשמרו מול רשימת אישורי ההגעה…"
            : undefined
      }
      onRetryRows={() => void rsvp.refresh()}
      canEdit={!onRetrySubscription}
      onRetrySubscription={onRetrySubscription}
      canViewGuests
      weddingDate={weddingDate}
      linkMutationVersion={0}
      onIssueLink={rsvp.issueLink}
      onClose={onClose}
    />
  );
}

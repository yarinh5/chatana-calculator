import { invitationOriginIssue } from "@/lib/invitation-origin";

const notice = {
  deployment:
    "זו כתובת של גרסת בדיקה. ייתכן שפתיחת הקישור תדרוש כניסה ל־Vercel או שהכתובת תפסיק לפעול.",
  device: "כתובת זו נפתחת במכשיר הנוכחי בלבד.",
  network: "כתובת זו שייכת לרשת מקומית. מחוץ לרשת ייתכן שהקישור לא ייפתח.",
  insecure: "האתר אינו פתוח בכתובת HTTPS מתאימה לשיתוף.",
};

export function InvitationLinkNotice() {
  const issue = invitationOriginIssue(window.location.origin);
  if (!issue) return null;
  return (
    <p className="my-2 rounded-xl border border-gold/40 bg-gold/10 p-3 text-sm text-foreground">
      <strong>קישור לבדיקה בלבד.</strong> {notice[issue]} כדי לשתף, פתחו את האתר בכתובת הציבורית
      המאובטחת וצרו שם קישור.
    </p>
  );
}

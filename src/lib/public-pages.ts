// Static share copy only. A link preview never needs an event, a name or a token.
export const sitePage = {
  title: "Wedding Budget IL — תכנון חתונה",
  description:
    "תכננו יחד את תקציב החתונה, נהלו ספקים ומוזמנים, עקבו אחרי אישורי הגעה וסדרו את מקומות הישיבה.",
};

export const invitationPages = [
  {
    path: /^\/rsvp\/[^/]+\/?$/,
    file: "rsvp-invitation.html",
    title: "אישור הגעה לחתונה | Wedding Budget IL",
    description:
      "נשמח לדעת אם תגיעו לחתונה. פתחו את הקישור האישי כדי להשיב ולעדכן את מספר המגיעים.",
  },
  {
    path: /^\/workspace\/join\/[^/]+\/?$/,
    file: "workspace-invitation.html",
    title: "הזמנה לתכנון משותף | Wedding Budget IL",
    description:
      "הוזמנתם להשתתף בתכנון החתונה. פתחו את הקישור והיכנסו עם כתובת המייל שאליה נשלחה ההזמנה.",
  },
];

export function invitationPage(pathname: string) {
  return invitationPages.find((page) => page.path.test(pathname));
}

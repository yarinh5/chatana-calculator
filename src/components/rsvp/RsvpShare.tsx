import { useLayoutEffect, useRef, useState } from "react";
import { Copy, ExternalLink, MessageCircle } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { invitationOriginIssue } from "@/lib/invitation-origin";

type CopyTarget = "link" | "message";

// The parent mounts this section only for a current, verified link.
export function RsvpShare({
  link,
  message,
  phone,
}: {
  link: string;
  message: string;
  phone: string | null;
}) {
  const linkInput = useRef<HTMLInputElement>(null);
  const messageInput = useRef<HTMLTextAreaElement>(null);
  const [manual, setManual] = useState<{ target: CopyTarget } | null>(null);
  const attempt = useRef(0);
  const whatsappUrl =
    phone && !invitationOriginIssue(new URL(link).origin)
      ? `https://wa.me/${phone}?text=${encodeURIComponent(message)}`
      : null;

  useLayoutEffect(
    () => () => {
      attempt.current++;
    },
    [],
  );
  useLayoutEffect(() => {
    if (!manual) return;
    const input = manual.target === "link" ? linkInput.current : messageInput.current;
    input?.focus();
    input?.select();
  }, [manual]);

  async function copy(target: CopyTarget) {
    const id = ++attempt.current;
    setManual(null);
    try {
      await navigator.clipboard.writeText(target === "link" ? link : message);
      if (id === attempt.current)
        toast.success(target === "link" ? "הקישור הועתק" : "ההודעה הועתקה");
    } catch {
      // A missing clipboard fails synchronously. Re-select even on a repeat tap.
      if (id === attempt.current) setManual({ target });
    }
  }

  return (
    <div className="rounded-xl border border-gold/40 bg-gold/10 p-3">
      <p className="text-xs font-semibold text-foreground">
        הקישור מוצג כעת בלבד. לאחר סגירת החלון יהיה צורך ליצור קישור חדש כדי להעתיק אותו שוב.
      </p>
      {manual?.target === "message" ? (
        <textarea
          ref={messageInput}
          aria-label="הודעה להעתקה ידנית"
          readOnly
          rows={6}
          value={message}
          onFocus={(event) => event.currentTarget.select()}
          className="mt-3 w-full min-w-0 rounded-lg border border-input bg-background p-2 text-base"
        />
      ) : (
        <p className="mt-3 whitespace-pre-line text-sm [overflow-wrap:anywhere]">
          {message.slice(0, -link.length).trimEnd()}
        </p>
      )}
      <input
        ref={linkInput}
        aria-label="קישור אישי לאישור הגעה"
        readOnly
        dir="ltr"
        value={link}
        onFocus={(event) => event.currentTarget.select()}
        className="mt-2 min-h-11 w-full min-w-0 rounded-lg border border-input bg-background px-3 text-sm"
      />
      {manual && (
        <p role="status" className="mt-2 text-sm">
          הדפדפן לא אפשר העתקה אוטומטית. להעתקה ידנית לחצו לחיצה ארוכה על הטקסט המסומן ובחרו
          ״העתקה״, או השתמשו בקיצור ההעתקה במקלדת.
        </p>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        <Button variant="outline" size="sm" onClick={() => void copy("link")}>
          <Copy size={14} /> העתק קישור
        </Button>
        <Button variant="outline" size="sm" onClick={() => void copy("message")}>
          <MessageCircle size={14} /> העתק הודעה
        </Button>
        {phone && (
          <Button
            variant="outline"
            size="sm"
            disabled={!whatsappUrl}
            onClick={() => {
              if (whatsappUrl) window.open(whatsappUrl, "_blank", "noopener,noreferrer");
            }}
          >
            <ExternalLink size={14} /> פתיחת WhatsApp
          </Button>
        )}
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        {phone ? (
          <>
            מספר היעד ב־WhatsApp <bdi dir="ltr">+{phone}</bdi>
          </>
        ) : (
          "חסר מספר טלפון תקין. אפשר להעתיק את ההודעה או לעדכן את המספר במוזמנים."
        )}
      </p>
    </div>
  );
}

import { useEffect, useLayoutEffect, useRef } from "react";
import { supabase } from "@/integrations/supabase/client";

// Give each background page its own deadline. A stalled ledger page must not
// hold up later arrivals. The parent signal still marks silent lifecycle exits.
export async function readReceptionPage<T>(
  background: AbortSignal | undefined,
  page: (signal?: AbortSignal) => PromiseLike<T>,
): Promise<T> {
  if (!background) return page();
  if (background.aborted) throw Error("Reception closed");
  const controller = new AbortController();
  let stop!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    stop = () => {
      reject(Error("Reception read interrupted"));
      controller.abort();
    };
  });
  const timer = window.setTimeout(stop, 15_000);
  background.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([interrupted, page(controller.signal)]);
  } finally {
    window.clearTimeout(timer);
    background.removeEventListener("abort", stop);
  }
}

/** Signals only. All displayed data must come from the capability-checked list RPCs. */
export function useReceptionSync(
  eventId: string | null,
  canViewGifts: boolean,
  onRead: (signal: AbortSignal) => Promise<void>,
) {
  // Keep the current read guards without reconnecting the channel on each render.
  const read = useRef(onRead);
  useLayoutEffect(() => {
    read.current = onRead;
  }, [onRead]);

  useEffect(() => {
    if (!eventId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let scheduled: number | undefined;
    let reading = false;
    let missedChange = false;
    const active = () =>
      !signal.aborted && document.visibilityState === "visible" && navigator.onLine;

    async function sync() {
      scheduled = undefined;
      if (!active()) return;
      reading = true;
      try {
        await read.current(signal);
      } finally {
        reading = false;
        if (missedChange) {
          missedChange = false;
          schedule();
        }
      }
    }

    function schedule() {
      if (!active()) return;
      if (reading) missedChange = true;
      else if (scheduled === undefined) scheduled = window.setTimeout(sync, 250);
    }

    // guests SELECT requires gift access. Restricted stations must only use the
    // masked RPC. Periodic reads also cover deletes, ledger-only changes and dropouts.
    const timer = window.setInterval(schedule, canViewGifts ? 60_000 : 15_000);
    document.addEventListener("visibilitychange", schedule);
    window.addEventListener("online", schedule);
    const scope = { schema: "public", table: "guests", filter: `event_id=eq.${eventId}` };
    const channel = canViewGifts
      ? supabase
          .channel(`reception_${eventId}`)
          .on("postgres_changes", { ...scope, event: "INSERT" }, schedule)
          .on("postgres_changes", { ...scope, event: "UPDATE" }, schedule)
          .on("system", {}, ({ extension, status }) => {
            if (extension === "postgres_changes" && status === "ok") schedule();
          })
          .subscribe()
      : null;
    schedule();
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.clearTimeout(scheduled);
      document.removeEventListener("visibilitychange", schedule);
      window.removeEventListener("online", schedule);
      if (channel) void supabase.removeChannel(channel);
    };
  }, [eventId, canViewGifts]);
}

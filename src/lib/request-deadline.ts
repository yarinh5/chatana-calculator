// End the wait even when a request is still queued before fetch sees its signal.
// A timeout can follow a committed write. Callers must check before retrying.
export async function withRequestDeadline<T>(
  request: (signal: AbortSignal) => PromiseLike<T>,
  parent?: AbortSignal,
  timeoutMs = 15_000,
): Promise<T> {
  if (parent?.aborted) throw Error("Request cancelled");
  const controller = new AbortController();
  let stop!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    stop = () => {
      reject(Error("Request interrupted"));
      controller.abort();
    };
  });
  const timer = window.setTimeout(stop, timeoutMs);
  parent?.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([interrupted, request(controller.signal)]);
  } finally {
    window.clearTimeout(timer);
    parent?.removeEventListener("abort", stop);
  }
}

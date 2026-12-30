/** A local check only. DNS, hosting and the public route still need deployment QA. */
export type InvitationOriginIssue = "device" | "network" | "insecure" | "deployment";

export function invitationOriginIssue(origin: string): InvitationOriginIssue | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return "insecure";
  }
  if (url.origin !== origin) return "insecure";
  const host = url.hostname.replace(/\.$/, "");
  // Branch and build URLs can require Vercel sign-in or expire. The project's
  // stable wed-calculator.vercel.app origin is separate from those deployments.
  if (/^wed-calculator-[a-z0-9-]+\.vercel\.app$/.test(host)) return "deployment";
  if (host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || host === "[::]")
    return "device";

  // URL normalizes numeric hosts and compresses IPv6, including IPv4-mapped literals.
  const mapped = /^\[::ffff:([0-9a-f]+):[0-9a-f]+\]$/.exec(host);
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (v4 || mapped) {
    const prefix = mapped ? parseInt(mapped[1], 16) : 0;
    const first = v4 ? Number(v4[1]) : prefix >> 8;
    const second = v4 ? Number(v4[2]) : prefix & 255;
    if (first === 127 || first === 0) return "device";
    if (
      first === 10 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) ||
      (first === 169 && second === 254) ||
      (first === 100 && second >= 64 && second <= 127)
    )
      return "network";
  } else if (host.startsWith("[")) {
    if (/^\[(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(host)) return "network";
  } else if (!host.includes(".") || /\.(local|lan|home\.arpa)$/.test(host)) {
    return "network";
  }
  return url.protocol === "https:" ? null : "insecure";
}

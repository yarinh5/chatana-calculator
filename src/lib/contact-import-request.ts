import { newSecureUuid } from "./secure-uuid.ts";

export function newContactImportRequestId(
  source: Pick<Crypto, "getRandomValues"> | undefined = globalThis.crypto,
): string {
  return newSecureUuid(source);
}

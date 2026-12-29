import { fromPickedContacts, type PickedContact, type RawContact } from "./contact-import.ts";

type BrowserContacts = {
  getProperties: () => Promise<string[]>;
  select: (properties: string[], options: { multiple: boolean }) => Promise<PickedContact[]>;
};

export type BrowserContactPicker =
  | { state: "insecure" | "embedded" | "unsupported" | "failed" }
  | { state: "checking"; manager: BrowserContacts }
  | { state: "ready"; supportsPhotos: boolean; pick: (photos: boolean) => Promise<RawContact[]> };

export function browserContactPicker(): BrowserContactPicker {
  if (typeof window === "undefined") return { state: "unsupported" };
  if (!window.isSecureContext) return { state: "insecure" };
  if (window.top !== window.self) return { state: "embedded" };
  try {
    const manager = (navigator as Navigator & { contacts?: BrowserContacts }).contacts;
    return typeof manager?.getProperties === "function" && typeof manager.select === "function"
      ? { state: "checking", manager }
      : { state: "unsupported" };
  } catch {
    return { state: "failed" };
  }
}

export async function checkContactProperties(
  manager: BrowserContacts,
): Promise<BrowserContactPicker> {
  try {
    const properties = await manager.getProperties();
    if (!properties.includes("name") || !properties.includes("tel"))
      return { state: "unsupported" };
    const supportsPhotos = properties.includes("icon");
    return {
      state: "ready",
      supportsPhotos,
      async pick(photos) {
        // select must run in the original click, before any other await.
        const includePhotos = supportsPhotos && photos;
        const fields = includePhotos ? ["name", "tel", "icon"] : ["name", "tel"];
        const selected = await manager.select(fields, { multiple: true });
        return fromPickedContacts(selected, { includePhotos });
      },
    };
  } catch {
    return { state: "failed" };
  }
}

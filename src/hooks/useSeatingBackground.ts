import { useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { DOCUMENT_BUCKET } from "@/lib/event-documents";
import { withRequestDeadline } from "@/lib/request-deadline";
import type { SeatingBackground } from "@/lib/seating-domain";
import type { LayoutDraft } from "@/lib/seating-layout-state";
import { newSecureUuid } from "@/lib/secure-uuid";

type ImageData = { id: string; url: string; imageWidth: number; imageHeight: number };
export type BackgroundPreview = ImageData & SeatingBackground;
type Placement = Omit<SeatingBackground, "id">;
type LocalPreview = { layoutId: string; file: File; placement: SeatingBackground };

const formats = new Set(["image/png", "image/jpeg", "image/webp"]);
const maxUploadBytes = 10 * 1024 * 1024;
// A floor plan can be 10 MB. Allow longer for its bytes than for the metadata RPC.
const imageTransferMs = 120_000;

function path(eventId: string, id: string) {
  return eventId + "/seating/" + id;
}

async function download(eventId: string, id: string, parent: AbortSignal) {
  const { data, error } = await withRequestDeadline(
    (signal) =>
      supabase.storage
        .from(DOCUMENT_BUCKET)
        .download(path(eventId, id), {}, { signal, cache: "no-store" }),
    parent,
    imageTransferMs,
  );
  if (error || !data || !formats.has(data.type) || data.size > maxUploadBytes)
    throw new Error("Invalid background");
  return data;
}

// A local preview never enters the plan, its snapshots or the network until explicitly attached.
export function useSeatingBackground(
  eventId: string,
  draft: LayoutDraft,
  drafts: readonly LayoutDraft[],
  onChange: (next?: SeatingBackground) => void,
) {
  const [preview, setPreview] = useState<LocalPreview | null>(null);
  const [image, setImage] = useState<ImageData | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const files = useRef(new Map<string, File>());
  const local = preview?.layoutId === draft.id ? preview : null;
  const placement = local?.placement ?? draft.history.present.background;
  const id = placement?.id;
  const file = local?.file ?? (id ? files.current.get(id) : undefined);

  useEffect(() => {
    setPreview(null);
    setFileError(null);
  }, [draft.id]);

  // Files stay in memory only while referenced by a draft or undo/redo in this workspace.
  useEffect(() => {
    if (!files.current.size) return;
    const ids = new Set<string>();
    for (const { history } of drafts) {
      for (const plan of [...history.past, history.present, ...history.future]) {
        if (plan.background) ids.add(plan.background.id);
      }
    }
    for (const key of files.current.keys()) if (!ids.has(key)) files.current.delete(key);
  }, [drafts]);

  useEffect(() => {
    setImage(null);
    if (!id) return;
    const controller = new AbortController();
    let url: string | undefined;
    setFailedId(null);
    async function open(imageId: string) {
      try {
        const blob = file ?? (await download(eventId, imageId, controller.signal));
        if (controller.signal.aborted) return;
        const probe = new Image();
        url = URL.createObjectURL(blob);
        probe.src = url;
        await probe.decode();
        if (controller.signal.aborted) return;
        if (
          !probe.naturalWidth ||
          !probe.naturalHeight ||
          probe.naturalWidth * probe.naturalHeight > 40_000_000
        )
          throw new Error("Invalid image dimensions");
        setImage({
          id: imageId,
          url,
          imageWidth: probe.naturalWidth,
          imageHeight: probe.naturalHeight,
        });
      } catch {
        if (!controller.signal.aborted) setFailedId(imageId);
      }
    }
    void open(id);
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [eventId, id, file, retry]);

  const background =
    placement && image?.id === placement.id && failedId !== id ? { ...placement, ...image } : null;
  const failed = !!id && failedId === id;
  function select(file?: File) {
    if (!file) return;
    if (!formats.has(file.type) || file.size < 1 || file.size > 15 * 1024 * 1024) {
      setFileError("בחרו תמונת PNG, JPG או WebP בגודל עד 15MB.");
      return;
    }
    setFileError(null);
    setPreview({
      layoutId: draft.id,
      file,
      placement: { id: newSecureUuid(), fit: "contain", scale: 1, opacity: 0.45 },
    });
  }
  function change(settings: Partial<Placement>) {
    if (!placement) return;
    const next = { ...placement, ...settings };
    if (local) setPreview({ ...local, placement: next });
    else onChange(next);
  }
  function attach() {
    if (!local || !background || local.file.size > maxUploadBytes) return;
    files.current.set(background.id, local.file);
    onChange(local.placement);
    setPreview(null);
    setFileError(null);
  }
  function remove() {
    setFileError(null);
    if (local) setPreview(null);
    else onChange();
  }

  async function prepareUpload(active: () => boolean) {
    const target = draft.history.present.background;
    if (!target) return;
    const imageFile = files.current.get(target.id);
    if (!imageFile) return;
    const { data, error } = await withRequestDeadline((signal) =>
      supabase
        .rpc("begin_seating_background_upload", {
          _event_id: eventId,
          _image_id: target.id,
        })
        .abortSignal(signal),
    );
    if (error || typeof data !== "boolean") throw error ?? new Error("Reservation failed");
    if (data || !active()) return;
    // The SDK upload has no cancellation signal. On an interrupted wait, stop
    // before saving the layout. An explicit retry rechecks the same path above.
    const { error: uploadError } = await withRequestDeadline(
      () =>
        supabase.storage.from(DOCUMENT_BUCKET).upload(path(eventId, target.id), imageFile, {
          contentType: imageFile.type,
          upsert: false,
        }),
      undefined,
      imageTransferMs,
    );
    if (uploadError) throw uploadError;
  }

  return {
    background,
    select,
    attach,
    remove,
    change,
    prepareUpload,
    localFile: local?.file,
    tooLarge: !!local && local.file.size > maxUploadBytes,
    hasImage: !!id,
    loading: !!id && !failed && !background,
    error: failed
      ? local
        ? "לא הצלחנו לפענח את התמונה. בחרו קובץ תקין עד 40 מיליון פיקסלים."
        : "לא הצלחנו להציג את התמונה. נסו לטעון את הרקע שוב."
      : fileError,
    retry:
      failed && !local
        ? () => {
            setFailedId(null);
            setRetry((value) => value + 1);
          }
        : null,
  };
}

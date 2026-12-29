import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

// The database owns all paths, including reservations that never got a file.
// Only Storage deletes objects. Only the DB can acknowledge an absent object.
export async function cleanDocumentBlobs(admin: SupabaseClient) {
  // Listing also retires unlinked floor plans after 24h. Read once, with
  // one lookahead job so checking hasMore doesn't sweep another batch.
  const limit = 100;
  const { data: jobs, error } = await admin.rpc("list_pending_document_cleanup", {
    _limit: limit,
  });
  if (error || !Array.isArray(jobs)) throw new Error("Document cleanup unavailable");
  const batch = jobs.slice(0, limit - 1);
  let cleaned = 0;
  let failed = 0;

  async function remove(path: string) {
    try {
      await admin.storage.from("wedding-documents").remove([path]);
    } catch {
      // The request may have succeeded before the connection broke.
    }
    // Also reconcile Storage errors (e.g. a missing file). False or an
    // indeterminate acknowledgment leaves the job for the next run.
    try {
      const receipt = await admin.rpc("complete_document_cleanup", { _object_path: path });
      if (!receipt.error && receipt.data === true) {
        cleaned++;
        return;
      }
    } catch {
      // Safe to retry: paths can never be reused.
    }
    failed++;
    try {
      await admin.rpc("record_document_cleanup_failure", { _object_path: path });
    } catch {
      // The outbox is durable even if recording the failure is interrupted.
    }
  }

  for (let i = 0; i < batch.length; i += 4) {
    await Promise.all(batch.slice(i, i + 4).map((job) => remove(job.object_path)));
  }
  return { cleaned, failed, hasMore: failed > 0 || jobs.length > batch.length };
}

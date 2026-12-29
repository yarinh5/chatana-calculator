import { timingSafeEqual } from "node:crypto";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { cleanDocumentBlobs } from "../_shared/document-cleanup.ts";

// Machine endpoint only. No user JWT, target path, bucket, or URL from the caller.
Deno.serve(async (request) => {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const expected = Deno.env.get("DOCUMENT_CLEANUP_TOKEN");
  if (!expected || !/^[a-f0-9]{64}$/.test(expected)) return new Response(null, { status: 503 });
  const supplied = request.headers.get("x-document-cleanup-token") ?? "";
  const encoder = new TextEncoder();
  if (
    !/^[a-f0-9]{64}$/.test(supplied) ||
    !timingSafeEqual(encoder.encode(expected), encoder.encode(supplied))
  ) {
    return new Response(null, { status: 401 });
  }

  try {
    const admin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      { auth: { persistSession: false, autoRefreshToken: false } },
    );
    const result = await cleanDocumentBlobs(admin);
    return Response.json(result, { status: result.failed ? 503 : 200 });
  } catch {
    return new Response(null, { status: 503 });
  }
});

// Never enable approval on the hosted app until the business number, provider,
// consent, pricing and delivery worker have all been provisioned.
export const campaignReviewQA =
  import.meta.env.DEV &&
  import.meta.env.MODE === "qa" &&
  import.meta.env.VITE_CAMPAIGN_REVIEW_QA === "true" &&
  ["http://127.0.0.1:54321", "http://127.0.0.1:46321"].includes(import.meta.env.VITE_SUPABASE_URL);

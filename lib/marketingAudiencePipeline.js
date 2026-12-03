// Pipeline filter for email template campaign audiences.
// "rent2buy" and "finance" each also cover Both contacts, matching the existing Customer
// Database Finance and Rent2Buy segments. "all" applies no pipeline filter
// so intentional cross-marketing still reaches every pipeline. The "only" options
// are stored separately so existing saved audiences keep their original meaning.
export const CAMPAIGN_AUDIENCE_PIPELINES = new Set(["all", "finance", "rent2buy", "both", "finance_only", "rent2buy_only"]);

export const AUDIENCE_PIPELINE_MEMBERS = Object.freeze({
  finance: Object.freeze(["finance", "both"]),
  rent2buy: Object.freeze(["rent2buy", "both"]),
  finance_only: Object.freeze(["finance"]),
  rent2buy_only: Object.freeze(["rent2buy"]),
});

export function audiencePipelineMembers(pipeline) {
  const value = String(pipeline || "all").toLowerCase();
  if (value === "all") return null;
  return AUDIENCE_PIPELINE_MEMBERS[value] || [value];
}

export function applyAudiencePipeline(query, pipeline) {
  const members = audiencePipelineMembers(pipeline);
  if (!members) return query;
  return members.length === 1 ? query.eq("pipeline", members[0]) : query.in("pipeline", members);
}

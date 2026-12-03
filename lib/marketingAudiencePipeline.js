// Pipeline filter for email template campaign audiences.
// "rent2buy" and "finance" each also cover Both contacts, matching the existing Customer
// Database Finance and Rent2Buy segments. "all" applies no pipeline filter
// so intentional cross-marketing still reaches every pipeline. Other values match exactly.
export const AUDIENCE_PIPELINE_MEMBERS = Object.freeze({
  finance: Object.freeze(["finance", "both"]),
  rent2buy: Object.freeze(["rent2buy", "both"]),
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

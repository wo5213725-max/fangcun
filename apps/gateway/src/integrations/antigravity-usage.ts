type Obj = Record<string, any>;
const obj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown): number | null => (typeof v === "number" || typeof v === "string" && /^\d+$/.test(v)) && Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null;
const validResetAt = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const parsed = Date.parse(v);
  return Number.isFinite(parsed) && parsed > 0 ? v : null;
};

/** Use the canonical generator record once, never its duplicate step/retry copies. */
export function projectTrajectoryUsage(response: Obj) {
  const generators: Obj[] = Array.isArray(response.trajectory?.generatorMetadata) ? response.trajectory.generatorMetadata.filter(obj) : [];
  const totals = { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let context: { used: number; limit: number; step: number | null } | null = null;
  for (const entry of generators) {
    const chat = obj(entry.chatModel) ? entry.chatModel : {};
    const window = chat.chatStartMetadata?.contextWindowMetadata;
    const used = count(window?.estimatedTokensUsed), limit = count(window?.maxContextTokens);
    if (used !== null && limit !== null && limit > 0) {
      const indices = Array.isArray(entry.stepIndices) ? entry.stepIndices.map(count).filter((n: number | null): n is number => n !== null) : [];
      context = { used, limit, step: indices.length ? Math.max(...indices) + 1 : null };
    }
    if (!obj(chat.usage)) continue;
    // Absent protobuf scalar counters mean zero; a missing usage record is unknown.
    const usage = chat.usage;
    if (!["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"].some(k => count(usage[k]) !== null)) continue;
    totals.calls++;
    for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) totals[key] += count(usage[key]) ?? 0;
  }
  const expected = count(response.numTotalGeneratorMetadata);
  return { usage: totals.calls ? totals : null, context,
    complete: expected !== null && expected === generators.length, recordedGenerators: generators.length };
}

/** Native quota-summary windows are authoritative; never infer a weekly bucket from model config. */
export function projectQuotaGroups(response: Obj) {
  const groups = Array.isArray(response.response?.groups) ? response.response.groups : [];
  return groups.filter(obj).map((group: Obj) => ({
    label: typeof group.displayName === "string" ? group.displayName : "模型组",
    buckets: (Array.isArray(group.buckets) ? group.buckets : []).filter(obj).map((bucket: Obj) => ({
      id: typeof bucket.bucketId === "string" ? bucket.bucketId : "",
      window: typeof bucket.window === "string" ? bucket.window.trim().toLowerCase() : "",
      label: typeof bucket.displayName === "string" ? bucket.displayName : "额度",
      remainingFraction: typeof bucket.remainingFraction === "number" && Number.isFinite(bucket.remainingFraction) && bucket.remainingFraction >= 0 && bucket.remainingFraction <= 1 ? bucket.remainingFraction : null,
      resetAt: validResetAt(bucket.resetTime),
      disabled: bucket.disabled === true,
    })).sort((a: {window:string}, b: {window:string}) => ((a.window === "5h" ? 0 : a.window === "weekly" ? 1 : 2) - (b.window === "5h" ? 0 : b.window === "weekly" ? 1 : 2))),
  }));
}

/** Compatibility for installed clients still reading per-model quotaInfo. Never substitute group numbers. */
export function projectLegacyModelQuotas(response: Obj) {
 return (Array.isArray(response.clientModelConfigs) ? response.clientModelConfigs : []).filter(obj).flatMap((model:Obj)=>{
  if(typeof model.modelId !== "string" || typeof model.label !== "string")return [];
  const value=model.quotaInfo?.remainingFraction,reset=model.quotaInfo?.resetTime;
  return [{id:model.modelId,label:model.label,remainingFraction:typeof value === "number" && Number.isFinite(value) && value>=0 && value<=1 ? value : null,resetAt:validResetAt(reset)}];
 });
}

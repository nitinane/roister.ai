import {AsyncLocalStorage} from "node:async_hooks";
import type {Pool, PoolClient} from "pg";

type Campaign = {id:string; owner:string; status:string; token_budget?:number|string|null; retry_at?:Date|string|null};
const active = new AsyncLocalStorage<{pool:Pool; campaign:Campaign; pendingRetry:boolean}>();
export function withCampaignUsage<T>(pool:Pool, campaign:Campaign, fn:()=>Promise<T>) {
  return active.run({pool,campaign,pendingRetry:Boolean(campaign.retry_at)}, fn);
}

export class BudgetExhausted extends Error {
  constructor() { super("The remaining campaign budget cannot cover the next model request. Adjust the token budget in Prompts, then resume."); }
}

export function parseTokenBudget(raw:unknown): number|null {
  if (raw == null || raw === "") return null;
  if ((typeof raw !== "number" && (typeof raw !== "string" || !/^\d+$/.test(raw))) ||
      !Number.isInteger(Number(raw)) || Number(raw) < 0 || Number(raw) > 2147483647) {
    throw Object.assign(new Error("Enter a whole token budget between 0 and 2147483647, or leave it blank."), {status:400});
  }
  return Number(raw);
}

function count(raw:unknown):number|null {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
}

export function reportedUsage(raw:unknown) {
  const u = raw as {prompt_tokens?:number; completion_tokens?:number; total_tokens?:number;
    completion_tokens_details?:{reasoning_tokens?:number}}|null;
  return {input:count(u?.prompt_tokens), output:count(u?.completion_tokens),
    total:count(u?.total_tokens), reasoning:count(u?.completion_tokens_details?.reasoning_tokens)};
}

type Estimate = {model:string; estimatedInput:number; estimatedOutput:number; retry?:boolean};
export async function meterModelCall<T>(plan:Estimate,
  run:(report:(usage:unknown)=>void, rejectedBeforeInference:()=>void)=>Promise<T>):Promise<T> {
  const context = active.getStore();
  if (!context) return run(()=>{},()=>{});
  const {pool,campaign} = context;
  const estimate = plan.estimatedInput + plan.estimatedOutput;
  if (![plan.estimatedInput,plan.estimatedOutput].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 2147483647)) {
    throw new Error("Invalid model token estimate.");
  }
  // The unique balance row serializes concurrent admissions. Reservation and
  // request registration commit together before an HTTP request may leave.
  const retry = Boolean(plan.retry || context.pendingRetry);
  context.pendingRetry = false;
  const reserved = await pool.query(`with admission as (
    insert into campaign_token_balance as b(campaign_id,accounted)
    select $1::uuid,$2::bigint where $3::bigint is null or $2::bigint <= $3
    on conflict(campaign_id) do update set accounted=b.accounted + excluded.accounted
    where $3 is null or b.accounted + excluded.accounted <= $3 returning campaign_id)
    insert into model_requests(campaign_id,owner,stage,model,estimated_input,reserved_output,accounted,retry)
    select campaign_id,$4,$5,$6,$7,$8,$2,$9 from admission returning id`,
    [campaign.id,estimate,campaign.token_budget ?? null,campaign.owner,campaign.status,plan.model,
      plan.estimatedInput,plan.estimatedOutput,retry]);
  if (!reserved.rowCount) throw new BudgetExhausted();
  let usage = reportedUsage(null), rejected = false, success = false;
  const started = performance.now();
  try {
    const value = await run(raw=>{usage=reportedUsage(raw);},()=>{rejected=true;});
    success = true;
    return value;
  } finally {
    // A lost response or a process crash may still have incurred provider usage.
    // Keep its allowance consumed unless we have a definitive refusal or usage.
    const accounted = usage.total ?? (rejected ? 0 :
      (usage.input ?? plan.estimatedInput) + (usage.output ?? plan.estimatedOutput));
    await pool.query(`with finished as (
      update model_requests set outcome=$2,input_tokens=$3,output_tokens=$4,total_tokens=$5,reasoning_tokens=$6,
        accounted=$7,latency_ms=$8 where id=$1 and outcome='reserved' returning campaign_id)
      update campaign_token_balance b set accounted=b.accounted + $7::bigint - $9::bigint
      from finished where b.campaign_id=finished.campaign_id`, [reserved.rows[0].id,
      success?"completed":rejected?"refused":"error",usage.input,usage.output,usage.total,usage.reasoning,
      accounted,Math.round(performance.now()-started),estimate]);
  }
}

export async function recordWork(db:PoolClient, campaign:Pick<Campaign,"id"|"status">,
  counts:Partial<Record<"cacheHits"|"localDecisions"|"deduplicatedInputs"|"aiEvaluations"|"extractedFacts"|"semanticFallback",number>>) {
  await db.query(`insert into campaign_scoring_work as w
    (campaign_id,stage,cache_hits,local_decisions,deduplicated_inputs,ai_evaluations,extracted_facts,semantic_fallback)
    values($1,$2,$3,$4,$5,$6,$7,$8) on conflict(campaign_id,stage) do update set
    cache_hits=w.cache_hits+excluded.cache_hits, local_decisions=w.local_decisions+excluded.local_decisions,
    deduplicated_inputs=w.deduplicated_inputs+excluded.deduplicated_inputs,
    ai_evaluations=w.ai_evaluations+excluded.ai_evaluations,
    extracted_facts=w.extracted_facts+excluded.extracted_facts, semantic_fallback=w.semantic_fallback+excluded.semantic_fallback`,
    [campaign.id,campaign.status,counts.cacheHits??0,counts.localDecisions??0,counts.deduplicatedInputs??0,counts.aiEvaluations??0,
      counts.extractedFacts??0,counts.semanticFallback??0]);
}

export async function campaignUsage(pool:Pool, id:string, owner:string) {
  const [requests,work] = await Promise.all([
    pool.query(`select stage,model,count(*)::int as requests,count(*) filter(where retry)::int as retries,
      sum(input_tokens) as input,sum(output_tokens) as output,sum(reasoning_tokens) as reasoning,
      sum(coalesce(total_tokens,input_tokens+output_tokens)) as reported,
      coalesce(sum(accounted) filter(where total_tokens is null and (input_tokens is null or output_tokens is null)),0) as estimated,
      sum(accounted) as accounted,sum(estimated_input) as estimated_input,sum(reserved_output) as reserved_output,
      count(*) filter(where outcome='reserved')::int as outstanding,round(avg(latency_ms)) as mean_ms
      from model_requests where campaign_id=$1 and owner=$2 group by stage,model order by stage,model`,[id,owner]),
    pool.query(`select stage,cache_hits,local_decisions,deduplicated_inputs,ai_evaluations,extracted_facts,semantic_fallback
      from campaign_scoring_work w join campaigns c on c.id=w.campaign_id
      where c.id=$1 and c.owner=$2 order by stage`,[id,owner])
  ]);
  return {requests:requests.rows,work:work.rows};
}

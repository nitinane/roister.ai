import type {Pool, PoolClient} from "pg";
import {batchLimit, classify, cleanRow, companyEvidence, generatePrompts, outsideHeadcount, postCheck, ProviderRateLimit, titleEvidence} from "./pipeline.ts";
import type {LeadRow, Verdict} from "./pipeline.ts";
import {cacheKey, canonicalEvidence, companyHost, lockCacheKeys} from "./scoring-cache.ts";
import {authoritativeCompanyChecks, authoritativeCompanyMismatch, companyEvidenceForReview, firmographicDecision, evaluateRules,
  projectTitle, extractedTitleDecision, needsTitleExtraction, semanticCompanyChecks, structuredTitle, unresolvedPrompt, type Rules} from "./rules.ts";
import {BudgetExhausted, recordWork, withCampaignUsage} from "./usage.ts";

type Stage = "preparing" | "company" | "title" | "finalizing";
type Campaign = {id:string; owner:string; status:Stage; company_prompt:string; title_prompt:string; icp_text:string;
  rules:Rules|null; retry_at:Date|null; token_budget:number|null};
type Source = {line:number; email:string; original:LeadRow};
type Group = {digest:string; item:LeadRow; lines:number[]};
type Result = {group:Group; verdict:Verdict};

async function score(db:PoolClient, meteringPool:Pool, campaign:Campaign, rows:Source[]) {
  const stage = campaign.status === "company" ? "company" : "title";
  const company = stage === "company";
  const projection:ReturnType<typeof projectTitle> = company ? {prompt:campaign.company_prompt,rules:campaign.rules} : projectTitle(campaign.rules,campaign.title_prompt);
  const {prompt,rules} = projection;
  const generated = campaign.rules?.version === 1 && !campaign.rules.sourceOnly && campaign.rules[stage] === prompt;
  const titleRules = company ? null : structuredTitle(rules,prompt);
  const companyChecks = company ? authoritativeCompanyChecks(campaign.rules,prompt) : null;
  const semanticChecks = company ? semanticCompanyChecks(campaign.rules,prompt) : undefined;
  const groups = new Map<string,Group>();
  for (const row of rows) {
    const item = company ? companyEvidence(row.original) : titleEvidence(row.original);
    const website = row.original["Company Website"];
    if (company && website) item["Company Domain"] = companyHost(website);
    const digest = cacheKey(campaign.owner,stage,prompt,company ? [generated,semanticChecks ?? null,canonicalEvidence(item,generated)] :
      [generated,titleRules?.criteria ?? null,titleRules?.titlePolicy ?? null,canonicalEvidence(item,generated)]);
    const group = groups.get(digest);
    if (group) group.lines.push(row.line);
    else groups.set(digest,{digest,item,lines:[row.line]});
  }
  const keys = [...groups.keys()];
  await lockCacheKeys(db,keys);
  const cached = await db.query<{digest:string; verdict:Verdict}>(`
    select digest,verdict from fit_cache where campaign_id=$1 and stage=$2 and digest=any($3::text[])
    union all select digest,result #>> '{}' as verdict from model_cache where owner=$4 and digest=any($3::text[])
  `,[campaign.id,stage,keys,campaign.owner]);
  const known = new Map(cached.rows.map(row => [row.digest,row.verdict]));

  async function checkpoint(results:Result[], metric:"cacheHits"|"localDecisions"|"aiEvaluations") {
    if (!results.length) return;
    const payload = JSON.stringify(results.map(({group,verdict}) => ({digest:group.digest,lines:group.lines,verdict})));
    if (metric === "aiEvaluations") {
      // An independent commit makes provider replies reusable after a worker crash.
      // These workspace cache rows have no foreign key to the locked campaign.
      await meteringPool.query(`insert into model_cache(owner,digest,result)
        select $1,digest,to_jsonb(verdict) from jsonb_to_recordset($2) r(digest text,verdict text)
        on conflict do nothing`,[campaign.owner,payload]);
    }
    await db.query(`insert into fit_cache(campaign_id,stage,digest,verdict)
      select $1,$2,digest,verdict from jsonb_to_recordset($3) r(digest text,verdict text)
      on conflict do nothing`,[campaign.id,stage,payload]);
    const column = company ? "company_fit" : "title_fit";
    await db.query(`update leads l set ${column}=r.verdict,
      status=$2 || case r.verdict when 'fit' then '_pass' else '_no_fit' end
      from jsonb_to_recordset($3) r(lines int[],verdict text)
      where l.campaign_id=$1 and l.line=any(r.lines)`,[campaign.id,stage,payload]);
    await recordWork(db,campaign,{[metric]:results.length,
      extractedFacts:metric==="aiEvaluations" && titleRules ? results.length : 0,
      semanticFallback:metric==="aiEvaluations" && !company && !titleRules ? results.length : 0,
      deduplicatedInputs:results.reduce((sum,r)=>sum+r.group.lines.length-1,0)});
    await db.query("RELEASE SAVEPOINT batch");
    await db.query("SAVEPOINT batch");
  }

  const hits:Result[] = [], local:Result[] = [], unresolved:Group[] = [];
  const undecidable:Group[] = [];
  async function checkpointUncertain(groups:Group[]) {
    if (!groups.length) return;
    // Insufficient evidence applies to a lead in this run. Keep it out of the shared verdict cache.
    await db.query("update leads set status=$2 where campaign_id=$1 and line=any($3::int[])",
      [campaign.id,stage+"_uncertain",groups.flatMap(group=>group.lines)]);
    await db.query("RELEASE SAVEPOINT batch");
    await db.query("SAVEPOINT batch");
  }
  for (const group of groups.values()) {
    if (projection.uncertain) { undecidable.push(group); continue; }
    const decision = company && (authoritativeCompanyMismatch(companyChecks,group.item) ||
      !campaign.rules && outsideHeadcount(prompt,group.item))
      ? "REJECT" : evaluateRules(rules,stage,prompt,group.item);
    if (decision === "REJECT") {
      local.push({group,verdict:"no_fit"});
      continue;
    }
    const hit = known.get(group.digest);
    if (hit) { hits.push({group,verdict:hit}); continue; }
    if (decision === "UNCERTAIN") {
      if (semanticChecks?.structuredOnly || (titleRules && !needsTitleExtraction(group.item))) undecidable.push(group);
      else unresolved.push(group);
    }
    else local.push({group,verdict:decision === "PASS" ? "fit" : "no_fit"});
  }
  await checkpoint(hits,"cacheHits");
  await checkpoint(local,"localDecisions");
  await checkpointUncertain(undecidable);
  if (unresolved.length) {
    const items = unresolved.map(group=>group.item);
    const rubric = unresolvedPrompt(campaign.rules,stage,prompt,items);
    const unknownCompanies:Group[] = [];
    await classify(rubric,items,company, async accepted => {
      await checkpoint(accepted.map(({index,verdict})=>({group:unresolved[index],verdict})),"aiEvaluations");
    },titleRules ? (item,spans)=>extractedTitleDecision(titleRules,item,spans) : undefined,
    async indices=>{
      const groups=indices.map(index=>unresolved[index]);
      if (company) unknownCompanies.push(...groups);
      else await checkpointUncertain(groups);
    },semanticChecks);
    const evidenceReady = unknownCompanies.filter(group=>firmographicDecision(semanticChecks,group.item)==="PASS" && companyEvidenceForReview(group.item)).length;
    if (unknownCompanies.length===unresolved.length && evidenceReady>1) {
      throw new Error("The company scorer returned insufficient evidence for every submitted company, including rows with descriptions, locations and headcounts. Saved decisions are retained. Retry processing to review the remaining batch.");
    }
    await checkpointUncertain(unknownCompanies);
  }
}

async function finalize(db: PoolClient, id: string, rows: Source[]) {
  const updates = rows.map(({ line, email, original }) => {
    const row = { ...original, Email: email };
    const reason = postCheck(row);
    const status = reason === "personal_email" ? "personal" : reason ? "mismatch" : "qualified";
    const cleaned = status === "qualified" ? cleanRow(row) : null;
    return { line, status, cleaned };
  });
  await db.query(
    `update leads l set status=r.status, cleaned=r.cleaned,
       first_name=coalesce(r.cleaned->>'First Name',l.first_name),
       company=coalesce(r.cleaned->>'Company Name',l.company)
     from jsonb_to_recordset($2) r(line int, status text, cleaned jsonb)
     where l.campaign_id=$1 and l.line=r.line`,
    [id, JSON.stringify(updates)],
  );
}

const stages = {
  company: { input: "pending", next: "title", size: 48 },
  title: { input: "company_pass", next: "finalizing", size: 128 },
  finalizing: { input: "title_pass", next: "complete", size: 200 },
} as const;

async function advance(db: PoolClient, meteringPool:Pool, job: Campaign) {
  if (job.status === "preparing") {
    const digest = cacheKey(job.owner,"preparing","",job.icp_text);
    await lockCacheKeys(db,[digest]);
    const cached = await db.query("select result from model_cache where owner=$1 and digest=$2",[job.owner,digest]);
    const prompts = cached.rows[0]?.result ?? await generatePrompts(job.icp_text);
    if (!cached.rowCount) await meteringPool.query("insert into model_cache values ($1,$2,$3) on conflict do nothing",
      [job.owner,digest,JSON.stringify(prompts)]);
    else await recordWork(db,job,{cacheHits:1});
    await db.query(
      "update campaigns set company_prompt=$2, title_prompt=$3, rules=$4, status='review', resume_stage=null where id=$1",
      [job.id, prompts.company, prompts.title,JSON.stringify(prompts.rules)],
    );
    return;
  }
  const stage = stages[job.status];
  const batch = await db.query<Source>(
    "select line,email,original from leads where campaign_id=$1 and status=$2 order by line limit $3",
    [job.id, stage.input, job.status === "finalizing" ? stage.size : batchLimit(job.status==="company")],
  );
  if (!batch.rows.length) {
    await db.query("update campaigns set status=$2, resume_stage=null where id=$1", [job.id, stage.next]);
  } else if (job.status === "finalizing") {
    await finalize(db, job.id, batch.rows);
  } else {
    await score(db, meteringPool, job, batch.rows);
  }
}

export async function retryTitleEvidence(db:Pick<Pool,"query">, id:string) {
  const result=await db.query(`with restarted as (
    update campaigns set status='title',error='',resume_stage=null,retry_at=null
    where id=$1 and status='complete' and exists (
      select 1 from leads where campaign_id=$1 and company_fit='fit' and status='title_uncertain')
    returning id
  )
  update leads set status='company_pass' from restarted
  where leads.campaign_id=restarted.id and company_fit='fit' and status='title_uncertain'`,[id]);
  return result.rowCount;
}

// Each transaction covers one bounded batch. A dropped connection releases its
// lock and rolls back both the decisions and their cache entries.
export async function processNext(pool: Pool, previous: string | null, campaignId: string | null = null, meteringPool = pool) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const { rows } = await db.query<Campaign>(
      `select id,owner,status,company_prompt,title_prompt,retry_at,rules,token_budget,
         case when status='preparing' then icp_text else '' end as icp_text from campaigns
       where status in ('preparing','company','title','finalizing') and ($2::uuid is null or id=$2)
       and ($2::uuid is not null or retry_at is null or retry_at <= now())
       order by (id > $1::uuid) desc, id limit 1 for update skip locked`,
      [previous,campaignId],
    );
    const job = rows[0];
    let retryAt = job?.retry_at;
    if (job && (!retryAt || retryAt.getTime() <= Date.now())) {
      if (retryAt) await db.query("update campaigns set retry_at=null where id=$1", [job.id]);
      retryAt = null;
      await db.query("SAVEPOINT batch");
      try {
        await withCampaignUsage(meteringPool,job,()=>advance(db,meteringPool,job));
      } catch (err) {
        await db.query("ROLLBACK TO SAVEPOINT batch");
        if (err instanceof ProviderRateLimit) {
          retryAt = err.retryAt;
          await db.query("update campaigns set retry_at=$2 where id=$1", [job.id, retryAt]);
        } else if (err instanceof BudgetExhausted) {
          await db.query("update campaigns set status='paused', resume_stage=$2, error=$3 where id=$1",
            [job.id, job.status, err.message]);
        } else {
          const message = err instanceof Error ? err.message : "Processing failed";
          await db.query("update campaigns set status='failed', resume_stage=$2, error=$3 where id=$1",
            [job.id, job.status, message.slice(0, 300)]);
        }
      }
    }
    await db.query("COMMIT");
    return job ? {id: job.id, delaySeconds: retryAt ? Math.max(1, Math.ceil((retryAt.getTime()-Date.now())/1000)) : 0} : null;
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    db.release();
  }
}

export function runWorker(pool: Pool, meteringPool = pool) {
  let stopped = false;
  let running = false;
  let requested = false;
  let previous: string | null = null;
  let timer: ReturnType<typeof setTimeout>;
  async function tick() {
    running = true;
    requested = false;
    // New work wakes the local process. The sweep also discovers work left
    // behind by another process, while allowing an idle Neon compute to sleep.
    let delay = 15 * 60_000;
    try {
      const processed = await processNext(pool, previous, null, meteringPool);
      if (processed) {
        previous = processed.id;
        delay = 0;
      } else {
        const {rows} = await pool.query("select min(retry_at) as due from campaigns where status in ('preparing','company','title','finalizing')");
        if (rows[0].due) delay = Math.min(delay, Math.max(1000, rows[0].due.getTime() - Date.now()));
      }
    } catch (err) {
      console.error("Campaign worker:", err instanceof Error ? err.message : "Database unavailable");
      delay = 30_000;
    }
    running = false;
    if (!stopped) timer = setTimeout(tick, requested ? 0 : delay);
  }
  function wake() {
    if (stopped) return;
    if (running) {
      requested = true;
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(tick, 0);
  }
  wake();
  return {
    wake,
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

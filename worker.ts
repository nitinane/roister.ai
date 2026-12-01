import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { classify, cleanRow, companyEvidence, generatePrompts, outsideHeadcount, postCheck, ProviderRateLimit, titleEvidence } from "./pipeline.ts";
import type { LeadRow } from "./pipeline.ts";

type Stage = "preparing" | "company" | "title" | "finalizing";
type Campaign = { id: string; owner: string; status: Stage; company_prompt: string; title_prompt: string; icp_text: string; retry_at: Date | null };
type Source = { line: number; email: string; original: LeadRow };
type Verdict = "fit" | "no_fit";

// Bump the version when changing extraction or scoring instructions.
function modelKey(stage: Stage, input: string) {
  return createHash("sha256").update(JSON.stringify([1, process.env.LLM_BASE_URL || "https://api.groq.com/openai/v1",
    process.env.LLM_MODEL || "openai/gpt-oss-20b", stage, input])).digest("hex");
}

async function score(db: PoolClient, campaign: Campaign, rows: Source[]) {
  const company = campaign.status === "company";
  const prompt = company ? campaign.company_prompt : campaign.title_prompt;
  const evidence = new Map<string, Record<string, string>>();
  const rowKeys = rows.map(({ original }) => {
    const item = company ? companyEvidence(original) : titleEvidence(original);
    const key = createHash("sha256").update(JSON.stringify([prompt, item])).digest("hex");
    evidence.set(key, item);
    return key;
  });

  const cached = await db.query<{ digest: string; verdict: Verdict }>(
    "select digest, verdict from fit_cache where campaign_id=$1 and stage=$2 and digest=any($3::text[])",
    [campaign.id, campaign.status, [...evidence.keys()]],
  );
  const verdicts = new Map(cached.rows.map(r => [r.digest, r.verdict]));
  const missing = [...evidence].filter(([key]) => !verdicts.has(key));
  if (missing.length) {
    const eligible = missing.filter(([,item])=>!company || !outsideHeadcount(prompt,item));
    const keys = eligible.map(([digest]) => modelKey(campaign.status, digest));
    const reused = await db.query<{digest:string; result:Verdict}>(
      "select digest,result from model_cache where owner=$1 and digest=any($2::text[])", [campaign.owner, keys]);
    const known = new Map(reused.rows.map(row => [row.digest,row.result]));
    const unseen = eligible.filter((_,i) => !known.has(keys[i]));
    const answers = await classify(prompt, unseen.map(([,item]) => item), company);
    const additions = unseen.map(([digest],i) => ({digest:modelKey(campaign.status,digest),result:answers[i]}));
    if (additions.length) {
      await db.query(`insert into model_cache(owner,digest,result) select $1,r.digest,r.result
        from jsonb_to_recordset($2) r(digest text,result jsonb) on conflict do nothing`,[campaign.owner,JSON.stringify(additions)]);
      for (const row of additions) known.set(row.digest,row.result);
    }
    const accepted = new Map(eligible.map(([digest],i) => [digest,known.get(keys[i])]));
    const fresh = missing.map(([digest]) => ({digest, verdict: accepted.get(digest) ?? "no_fit"}));
    await db.query(
      `insert into fit_cache (campaign_id,stage,digest,verdict)
       select $1,$2,digest,verdict from jsonb_to_recordset($3) r(digest text, verdict text)`,
      [campaign.id, campaign.status, JSON.stringify(fresh)],
    );
    for (const { digest, verdict } of fresh) verdicts.set(digest, verdict);
  }

  const updates = rows.map(({ line }, index) => {
    const verdict = verdicts.get(rowKeys[index]);
    return { line, verdict, status: campaign.status + (verdict === "fit" ? "_pass" : "_no_fit") };
  });
  const column = company ? "company_fit" : "title_fit";
  await db.query(
    `update leads l set ${column}=r.verdict, status=r.status
     from jsonb_to_recordset($2) r(line int, verdict text, status text)
     where l.campaign_id=$1 and l.line=r.line`,
    [campaign.id, JSON.stringify(updates)],
  );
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
  company: { input: "pending", next: "title", size: 12 },
  title: { input: "company_pass", next: "finalizing", size: 32 },
  finalizing: { input: "title_pass", next: "complete", size: 200 },
} as const;

async function advance(db: PoolClient, job: Campaign) {
  if (job.status === "preparing") {
    const digest = modelKey("preparing", job.icp_text);
    const cached = await db.query("select result from model_cache where owner=$1 and digest=$2",[job.owner,digest]);
    const prompts = cached.rows[0]?.result ?? await generatePrompts(job.icp_text);
    if (!cached.rowCount) await db.query("insert into model_cache values ($1,$2,$3) on conflict do nothing",
      [job.owner,digest,JSON.stringify(prompts)]);
    await db.query(
      "update campaigns set company_prompt=$2, title_prompt=$3, status='review', resume_stage=null where id=$1",
      [job.id, prompts.company, prompts.title],
    );
    return;
  }
  const stage = stages[job.status];
  const batch = await db.query<Source>(
    "select line,email,original from leads where campaign_id=$1 and status=$2 order by line limit $3",
    [job.id, stage.input, stage.size],
  );
  if (!batch.rows.length) {
    await db.query("update campaigns set status=$2, resume_stage=null where id=$1", [job.id, stage.next]);
  } else if (job.status === "finalizing") {
    await finalize(db, job.id, batch.rows);
  } else {
    await score(db, job, batch.rows);
  }
}

// Each transaction covers one bounded batch. A dropped connection releases its
// lock and rolls back both the decisions and their cache entries.
export async function processNext(pool: Pool, previous: string | null, campaignId: string | null = null) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const { rows } = await db.query<Campaign>(
      `select id,owner,status,company_prompt,title_prompt,retry_at,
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
      await db.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [job.id]);
      await db.query("SAVEPOINT batch");
      try {
        await advance(db, job);
      } catch (err) {
        await db.query("ROLLBACK TO SAVEPOINT batch");
        if (err instanceof ProviderRateLimit) {
          retryAt = err.retryAt;
          await db.query("update campaigns set retry_at=$2 where id=$1", [job.id, retryAt]);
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

export function runWorker(pool: Pool) {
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
      const processed = await processNext(pool, previous);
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

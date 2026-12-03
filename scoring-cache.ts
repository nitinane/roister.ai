import {createHash} from "node:crypto";
import {parse} from "tldts";
import type {PoolClient} from "pg";
import type {LeadRow} from "./pipeline.ts";

const policy = "qualification-v2";
export function cacheKey(owner:string, stage:string, prompt:string, evidence:unknown) {
  const endpoint = (process.env.LLM_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/+$/, "");
  const model = process.env.LLM_MODEL || "openai/gpt-oss-20b";
  const reasoning = endpoint === "https://api.groq.com/openai/v1" && /^openai\/gpt-oss-(20|120)b$/.test(model) ? "low" : "default";
  const version = stage === "preparing" ? "prompts-v4" : stage === "title" ? "title-v5" : stage === "company" ? "company-v8" : policy;
  return createHash("sha256").update(JSON.stringify([version,owner,stage,endpoint,model,reasoning,
    process.env.MODEL_MAX_OUTPUT_TOKENS || "8192",prompt,evidence])).digest("hex");
}

export function companyHost(website:string) {
  const host = parse(website.trim(), {allowPrivateDomains:true,validateHostname:true}).hostname;
  return host?.toLowerCase().replace(/^www\./,"") || website.trim();
}

// Preserve free text, acronyms and all facts that can change a decision. Only
// reviewed generated rubrics use the normalized labels and domain-bound names.
export function canonicalEvidence(item:LeadRow, generated:boolean) {
  const labels = new Set(["Title","Department","Seniority","Company Industry","Company Country","Company State","Company City"]);
  return Object.keys(item).sort().map(key => {
    let value = item[key];
    if (generated && (labels.has(key) || key === "Company Name")) {
      value = value.normalize("NFC").trim().replace(/\s+/g," ").toLowerCase();
      if (key === "Company Name" && item["Company Domain"]) {
        value = value.replace(/[,\s]+(?:inc\.?|ltd\.?|llc|limited|incorporated)$/i,"").trim() || value;
      }
    }
    return [key,value];
  });
}

export async function lockCacheKeys(db:PoolClient, keys:string[]) {
  // Every worker acquires PostgreSQL advisory locks in the same numeric order.
  // A subsequent READ COMMITTED select sees decisions committed while waiting.
  await db.query(`select pg_advisory_xact_lock(k) from
    (select distinct hashtextextended(d,1) k from unnest($1::text[]) as t(d) order by k) ordered`,[keys]);
}

import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import pg from "pg";
import {processNext} from "../worker.ts";
import {criteria, type Criteria} from "../rules.ts";

const heldOut = process.argv.includes("--held-out");
const titleOnly = heldOut || process.argv.includes("--title-only");
const rows = (await readFile(new URL("./validation-fixture.tsv",import.meta.url),"utf8"))
  .trim().split(/\r?\n/).slice(1).map(line=>line.split("\t"));
assert.equal(rows.length,28);
const fixture = heldOut ? (await readFile(new URL("./title-held-out.tsv",import.meta.url),"utf8"))
  .trim().split(/\r?\n/).slice(1).map(line=>line.split("\t")) : titleOnly ? rows.filter(row=>row[9]==="fit") : rows.slice(0,24);
assert.ok(fixture.every(row=>row.length===12));
const company = "Require a company that itself sells market research or commissioned market intelligence. Using research internally or merely serving researchers is insufficient.\nRequired employee count: 51-200. Use the numeric headcount when available; it takes precedence over a size band.\nRequired company location: North America; Europe";
const title = "Target Chief Marketing Officer, Director of Sales, VP of Strategy, or Sales Manager. Accept equivalents when function and authority match. A second function or title is allowed when the target role is explicitly present. Exclude associates below director and assistants to managers, and sales operations roles without direct sales responsibility."+
  (titleOnly ? " Head of Sales qualifies when the supplied seniority confirms director level. An explicitly named CMO in a compound title establishes the role despite conflicting generic department or seniority tags." : "");
const rules = {version:1,company,title,titlePolicy:titleOnly ? {headUsesSeniority:true,preferExplicitCompound:true} : undefined,criteria:{
  ...Object.fromEntries(Object.keys(criteria).map(k=>[k,[]])),
  business:["Sells market research or commissioned market intelligence"],headcount:["51-200"],
  geography:["North America","Europe"],primary:["Chief Marketing Officer","Director of Sales","VP of Strategy","Sales Manager"],
} as Criteria};

const mock = process.argv.includes("--mock");
if (!mock && !process.argv.includes("--live")) {
  console.log("Validated 24 fictional rows and labels. Live mode needs explicit approval, TEST_BASELINE_DIR and TEST_DATABASE_URL.");
  process.exit(0);
}
if (mock) process.env.LLM_API_KEY = "mock";
assert.ok(process.env.LLM_API_KEY,"Set LLM_API_KEY through the environment.");
if (!titleOnly) assert.ok(process.env.TEST_BASELINE_DIR,"Set TEST_BASELINE_DIR to an installed checkout of 4b92d18.");
const dbUrl = new URL(process.env.TEST_DATABASE_URL!);
assert.ok(["localhost","127.0.0.1","[::1]"].includes(dbUrl.hostname) && !dbUrl.search);
const baseline = resolve(process.env.TEST_BASELINE_DIR ?? ".");
const baselineNext = titleOnly ? undefined : (await import(pathToFileURL(resolve(baseline,"worker.ts")).href)).processNext;
process.env.LLM_BASE_URL = "https://api.groq.com/openai/v1";
process.env.LLM_MODEL = "openai/gpt-oss-20b";

const outputLimit = 2048, admissionLimit = heldOut ? 6500 : titleOnly ? 10000 : 36000, requestLimit = heldOut ? 2 : titleOnly ? 3 : 8;
let reserved = 0, run = "";
const requests: {run:string; stage:string; status:number; latencyMs:number; retry:boolean; input?:number; output?:number; total?:number; reasoning?:number}[] = [];
const previouslySent = new Set<string>();
const send = globalThis.fetch;
globalThis.fetch = async (resource, init) => {
  assert.equal(String(resource),"https://api.groq.com/openai/v1/chat/completions");
  if (run === "optimized warm") throw new Error("Warm-cache run attempted model inference.");
  const body = JSON.parse(String(init?.body));
  assert.equal(body.model,"openai/gpt-oss-20b");
  assert.equal(body.reasoning_effort,"low");
  body.max_completion_tokens = outputLimit;
  const payload = JSON.parse(body.messages[1].content);
  const facts = payload.rubric === "";
  const stage = facts || payload.rubric.startsWith("Target Chief") ? "title" : "company";
  const wire = JSON.stringify(body);
  // One token per serialized byte plus allowance for provider formatting.
  const allowance = Buffer.byteLength(wire) + 512 + outputLimit;
  if (requests.length >= requestLimit || reserved + allowance > admissionLimit) throw new Error("Benchmark admission limit reached.");
  reserved += allowance;
  const evidence = payload.records?.map((record:{attributes:unknown})=>record.attributes) ??
    payload.rows.map((row:unknown[])=>Object.fromEntries(payload.columns.slice(1).map((key:string,i:number)=>[key,row[i+1]])));
  const keys = evidence.map((item:object)=>JSON.stringify([run,stage,Object.entries(item).filter(([,value])=>value!=null).sort()]));
  const measurement = {run,stage,status:0,latencyMs:0,retry:keys.some((key:string)=>previouslySent.has(key))} as typeof requests[number];
  keys.forEach((key:string)=>previouslySent.add(key));
  requests.push(measurement);
  const start = performance.now();
  try {
    const response = mock ? mockReply(payload,stage) : await send(resource,{...init,body:wire});
    measurement.status = response.status;
    const json = await response.clone().json().catch(()=>null);
    if (facts) {
      let entries:unknown;
      try { entries = JSON.parse(json?.choices?.[0]?.message?.content ?? "").d; } catch {/* measured by validator */}
      // This harness sends fictional fixtures only. Retain only the evidence contract.
      if (Array.isArray(entries)) {
        const audit = payload.rows.map(([id,...values]:[number,...unknown[]])=>{
          const title = values[payload.columns.indexOf("Title")-1];
          const entry = entries.find(e=>typeof e==="string" && e.startsWith(id+"|"));
          const spans = typeof title==="string" && typeof entry==="string" && entry.startsWith(id+"|R|")
            ? entry.slice(String(id).length+3).split("~").filter(span=>span && title.includes(span)) : [];
          return {id,title,spans};
        });
        console.log(JSON.stringify({run,factEvidence:audit}));
      }
    }
    Object.assign(measurement,{input:json?.usage?.prompt_tokens,output:json?.usage?.completion_tokens,
      total:json?.usage?.total_tokens,reasoning:json?.usage?.completion_tokens_details?.reasoning_tokens});
    return response;
  } finally {
    measurement.latencyMs = Math.round(performance.now()-start);
  }
};

function mockReply(payload: {rubric:string;records?:{id:number;attributes:Record<string,string>}[];
  columns:string[];rows:[number,...string[]][]}, stage:string) {
  const companyStage = stage === "company";
  const records = payload.records ?? payload.rows.map(([id,...values])=>({id,
    attributes:Object.fromEntries(payload.columns.slice(1).map((field,i)=>[field,values[i]]))}));
  const decisions = records.map(({id,attributes})=>{
    const row = fixture.find(r=>companyStage ? (payload.records ? r[1]===attributes["Company Name"] : r[5]===attributes["Company Description"]) : r[6]===attributes.Title && r[10]!=="-");
    assert.ok(row);
    return {id,fit:row[companyStage?9:10]==="fit",quote:row[5],title:row[6]};
  });
  const content = payload.rubric === "" ? {d:decisions.map(({id,title})=>id+"|R|"+title.split(/\s*[|·•]\s*/u).join("~"))} :
    payload.records ? Object.fromEntries(decisions.map(({id,fit,quote})=>
    [id,companyStage ? fit?quote:"" : fit?"fit":"no_fit"])) :
    {d:decisions.map(({id,fit,title})=>companyStage
      ? {i:id,a:[{c:0,s:fit?"S":"C"}]}
      : id+"|"+(fit?"F|"+title+"|"+title:"M"))};
  return Response.json({choices:[{message:{content:JSON.stringify(content)}}]});
}

const admin = new pg.Pool({connectionString:dbUrl.href});
async function arm(optimized:boolean) {
  const schema = "live_fixture_"+randomUUID().replaceAll("-","");
  await admin.query("create schema "+schema);
  const config = {connectionString:dbUrl.href,options:"-c search_path="+schema};
  const pool = new pg.Pool(config), meter = new pg.Pool(config);
  try {
    const sql = optimized ? new URL("../schema.sql",import.meta.url) : resolve(baseline,"schema.sql");
    await pool.query(await readFile(sql,"utf8"));
    for (const label of optimized ? ["optimized cold","optimized warm"] : ["baseline"]) {
      run = label;
      const {rows:[{id}]} = await pool.query("insert into campaigns(owner,name,status,company_prompt,title_prompt) values ('benchmark',$1,$2,$3,$4) returning id",[label,titleOnly?"title":"company",company,title]);
      if (optimized) await pool.query("update campaigns set rules=$2 where id=$1",[id,rules]);
      for (const [key,name,domain,size,country,description,role,department,seniority] of fixture) {
        const email = "lead"+key+"@"+domain;
        await pool.query("insert into leads(campaign_id,line,email,status,company_fit,original) values ($1,$2,$3,$4,$5,$6)",[id,Number(key),email,
          titleOnly?"company_pass":"pending",titleOnly?"fit":null,
          {"Company Name":name,"Company Website":domain,"Company Size":size,"Company Country":country,
            "Company Description":description,Title:role,Department:department,Seniority:seniority,Email:email}]);
      }
      const start = performance.now();
      let status = "", error = "";
      for (let i=0;i<20;i++) {
        const next = optimized ? await processNext(pool,null,id,meter) : await baselineNext(pool,null,id);
        ({status,error} = (await pool.query("select status,error from campaigns where id=$1",[id])).rows[0]);
        if (["complete","failed","paused"].includes(status) || next?.delaySeconds) break;
      }
      const {rows} = await pool.query("select line,company_fit,title_fit,status from leads where campaign_id=$1 order by line",[id]);
      const discrepancies = rows.flatMap((row,i) => {
        const expected = fixture[i].slice(9), actual = [row.company_fit ?? "-",row.title_fit ?? "-",row.status==="qualified"?"fit":status==="complete"?"no_fit":"unresolved"];
        return expected.every((label,index)=>label===actual[index]) ? [] : [{lead:fixture[i][0],expected,actual}];
      });
      const observed = requests.filter(r=>r.run===run);
      const provenance = optimized ? (await pool.query("select local_decisions,extracted_facts,semantic_fallback,cache_hits from campaign_scoring_work where campaign_id=$1 and stage='title'",[id])).rows[0] : undefined;
      const sum = (field:"input"|"output"|"total"|"reasoning") => {
        const reported = observed.flatMap(r=>r[field] == null ? [] : [r[field]!]);
        return {tokens:reported.length || !observed.length ? reported.reduce((a,b)=>a+b,0) : null,reportedRequests:reported.length};
      };
      console.log(JSON.stringify({run,status,error,elapsedMs:Math.round(performance.now()-start),discrepancies,provenance,
        requests:observed.length,retries:observed.filter(r=>r.retry).length,
        input:sum("input"),output:sum("output"),total:sum("total"),reasoning:sum("reasoning")}));
      if (status !== "complete") break;
    }
  } finally {
    await Promise.all([pool.end(),meter.end()]);
    await admin.query("drop schema "+schema+" cascade");
  }
}
try {
  if (!titleOnly) await arm(false);
  await arm(true);
} finally {
  console.log(JSON.stringify({mode:mock?"mock":"live",admissionEstimate:reserved,requests}));
  await admin.end();
}

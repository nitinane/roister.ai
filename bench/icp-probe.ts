import assert from "node:assert/strict";
import {readFile,writeFile} from "node:fs/promises";
import {PDFParse} from "pdf-parse";
import {generatePrompts} from "../pipeline.ts";

const parser = new PDFParse({data:await readFile(new URL("../fixtures/roister_test_icp.pdf",import.meta.url))});
let icp:string;
try {icp=(await parser.getText()).text.replace(/-- \d+ of \d+ --/g,"").trim();}
finally {await parser.destroy();}
assert.match(icp,/Fictional QA campaign/);
if (!process.argv.includes("--live")) {
  console.log("Fictional ICP PDF extracted. Live mode requires separate approval. Limits: 2 requests, 12,000 estimated tokens, 2,048 completion tokens per request.");
  process.exit(0);
}

assert.ok(process.env.LLM_API_KEY,"Set the Groq credential through the environment.");
process.env.LLM_BASE_URL = "https://api.groq.com/openai/v1";
process.env.LLM_MODEL = "openai/gpt-oss-20b";
const send = globalThis.fetch;
const requests:{stage:string;status:number;elapsedMs:number;input?:number;completion?:number;total?:number;reasoning?:number}[] = [];
const replies:{stage:string;content:string}[] = [];
let admitted = 0;
globalThis.fetch = async (resource,init)=>{
  assert.equal(String(resource),"https://api.groq.com/openai/v1/chat/completions");
  const body=JSON.parse(String(init?.body));
  assert.equal(body.model,"openai/gpt-oss-20b");
  assert.equal(body.reasoning_effort,"low");
  const input=JSON.parse(body.messages[1].content);
  assert.ok(input.profile || input.passages,"Only ICP extraction is authorized");
  body.max_completion_tokens=2048;
  const wire=JSON.stringify(body);
  const allowance=Buffer.byteLength(wire)+512+2048;
  if(requests.length>=2 || admitted+allowance>12000) throw new Error("ICP probe admission limit reached.");
  admitted+=allowance;
  const meter = {stage:input.profile?"quotes":"source references",status:0,elapsedMs:0} as typeof requests[number];
  requests.push(meter);
  const start=performance.now();
  try {
    const response=await send(resource,{...init,body:wire});
    meter.status=response.status;
    const envelope=await response.clone().json().catch(()=>null);
    const usage=envelope?.usage;
    const content=envelope?.choices?.[0]?.message?.content;
    if (typeof content==="string") replies.push({stage:meter.stage,content});
    Object.assign(meter,{input:usage?.prompt_tokens,completion:usage?.completion_tokens,
      total:usage?.total_tokens,reasoning:usage?.completion_tokens_details?.reasoning_tokens});
    return response;
  } finally {meter.elapsedMs=Math.round(performance.now()-start);}
};
let verified:Awaited<ReturnType<typeof generatePrompts>>|undefined;
try {
  const prompts=await generatePrompts(icp);
  verified=prompts;
  const company=prompts.company.replace(/\s+/g," "), title=prompts.title.replace(/\s+/g," ");
  assert.match(company,/50.*500/);
  assert.match(company,/United States.*Canada/i);
  assert.match(company,/retailers.*consultancies.*consumer-only/i);
  for (const role of ["Sales Manager","Sales Director","VP of Strategy"]) assert.ok(title.includes(role));
  assert.match(title,/exact.*not minimum/i);
  assert.match(title,/associate.*assistant.*deputy/i);
  console.log({verifiedPromptPair:true,structuredRules:!!prompts.rules});
} finally {
  if (process.env.ICP_PROBE_CAPTURE) await writeFile(process.env.ICP_PROBE_CAPTURE,
    JSON.stringify({replies,prompts:verified}),{flag:"wx"});
  console.log(JSON.stringify({admitted,requests}));
}

/**
 * Offline transport comparison against the original classifier. Hand-labeled fictional cases
 * exercise the same verdicts through both wire formats. This measures payload sizes and
 * retry amplification, not real-model accuracy. No model credentials or database required.
 */
import {execFileSync} from "node:child_process";
import {stripTypeScriptTypes} from "node:module";
import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";
import {classify,estimateTokens} from "../model.ts";
import type {LeadRow,Verdict} from "../pipeline.ts";

const root=fileURLToPath(new URL("../",import.meta.url));
const baselineSource=execFileSync("git",["show","4b92d18:pipeline.ts"],{cwd:root,encoding:"utf8"})
  .replace('"csv-parse/sync"',JSON.stringify(import.meta.resolve("csv-parse/sync")))
  .replace('"tldts"',JSON.stringify(import.meta.resolve("tldts")));
const {classify:baseline}=await import("data:text/javascript;base64,"+Buffer.from(stripTypeScriptTypes(baselineSource)).toString("base64"));
process.env.LLM_API_KEY="offline";
const profiles=[
  ["Publishes consumer market research reports and runs primary interviews for clients.", "market research", "United States", "81","fit"],
  ["Supplies commercial truck parts. Its team uses market research to select inventory.", "transportation", "Germany","90","no_fit"],
  ["Runs commissioned brand research and consumer surveys for clients.", "consulting","Canada","50","no_fit"],
  ["Runs commissioned brand research and consumer surveys for clients.", "consulting","Canada","51","fit"],
  ["Provides market intelligence to clients in technology and finance.", "market research","Japan","95","no_fit"],
  ["Develops mobile tools used by researchers. Its clients conduct their own studies.", "software","France","125","no_fit"],
];
const roles=[
  ["CMO","Marketing","C-level","fit"],["Director of Sales","Sales","Director","fit"],
  ["Sales Analyst","Sales","Individual contributor","no_fit"],["Director of Sales Operations","Operations","Director","no_fit"],
  ["Sales Manager","Sales","Manager","fit"],["Strategy Intern","Strategy","Intern","no_fit"],
];
const companyPrompt="Require a market research provider with 51–200 employees in North America or Europe. Exclude vendors merely serving research providers.";
const titlePrompt="Require a Chief Marketing Officer, Director of Sales, VP of Strategy or Sales Manager with equivalent function and authority.";

function fixture(company:boolean,i:number):{row:LeadRow; expected:Verdict} {
  if(company) {
    const [description,industry,country,size,expected]=profiles[i%profiles.length];
    return {row:{"Company Name":"Fixture firm "+i,"Company Description":description,"Company Industry":industry,
      "Company Size":size,"Company Country":country},expected:expected as Verdict};
  }
  const [Title,Department,Seniority,expected]=roles[i%roles.length];
  return {row:{Title,Department,Seniority},expected:expected as Verdict};
}

// Independent simulated semantic provider, shared by baseline and optimized runs.
function mockEvidence(row:LeadRow, company:boolean) {
  if(!company) return /^(CMO|Director of Sales|Sales Manager)$/.test(row.Title)?"fit":"";
  const n=Number(row["Company Size"]),d=row["Company Description"];
  if(n<51 || n>200 || row["Company Country"]==="Japan")return "";
  return d.match(/consumer market research reports|commissioned brand research|market intelligence/)?.[0]??"";
}

async function measure(old:boolean,company:boolean,size:number,inject:boolean) {
  process.env[company?"COMPANY_BATCH_SIZE":"TITLE_BATCH_SIZE"]=String(size);
  const fixtures=Array.from({length:company?96:256},(_,i)=>fixture(company,i));
  let input=0,output=0,calls=0,submissions=0;
  globalThis.fetch=async (_url,init)=>{
    const body=JSON.parse(String(init?.body)), data=JSON.parse(body.messages[1].content);
    input+=estimateTokens(JSON.stringify({messages:body.messages,response_format:body.response_format}))+32;
    const rows:{id:number;attributes:LeadRow}[]=old?data.records:data.rows.map(([id,...values]:(string|number)[])=>({
      id,attributes:Object.fromEntries(data.columns.slice(1).map((field:string,i:number)=>[field,values[i]])),
    }));
    calls++;submissions+=rows.length;
    // Remove one ID from the first reply to model a recoverable, partial response.
    const answered=inject && calls===1 ? rows.slice(0,-1):rows;
    const decisions=answered.map(({id,attributes})=>({id,proof:mockEvidence(attributes,company),title:attributes.Title}));
    const result=old ? Object.fromEntries(decisions.map(({id,proof})=>[id,company?proof:proof||"no_fit"]))
      : {d:decisions.map(({id,proof,title})=>company
        ? {i:id,a:[{c:0,s:proof?"S":"C",e:[data.columns.indexOf("Company Description")]}]}
        : id+"|"+(proof?"F|"+title+"|"+title:"M"))};
    const content=JSON.stringify(result);
    output+=estimateTokens(content);
    await new Promise(resolve=>setTimeout(resolve,2)); // fixed mock round-trip, same for both protocols
    return Response.json({choices:[{message:{content}}]});
  };
  const verdicts:Verdict[]=[];
  const start=performance.now();
  for(let i=0;i<fixtures.length;i+=size) {
    const rows=fixtures.slice(i,i+size).map(x=>x.row),prompt=company?companyPrompt:titlePrompt;
    if(old) {
      try{verdicts.push(...await baseline(prompt,rows,company));}
      catch(err){if(!inject || calls!==1)throw err;verdicts.push(...await baseline(prompt,rows,company));}
    } else verdicts.push(...await classify(prompt,rows,company));
  }
  assert.deepEqual(verdicts,fixtures.map(x=>x.expected));
  return {stage:company?"company":"title",protocol:old?"baseline":"compact",cap:size,fault:inject?1:0,
    requests:calls,extraRows:submissions-fixtures.length,inputEst:input,outputEst:output,
    estPerDecision:+((input+output)/fixtures.length).toFixed(2),correct:verdicts.length,elapsedMs:+(performance.now()-start).toFixed(1)};
}

const measurements=[];
for(const company of [true,false]) for(const fault of [false,true]) {
  const sizes=company?[12,24,48]:[32,64,128];
  measurements.push(await measure(true,company,sizes[0],fault));
  for(const size of sizes)measurements.push(await measure(false,company,size,fault));
}
console.table(measurements);

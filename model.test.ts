import assert from "node:assert/strict";
import test, {type TestContext} from "node:test";
import {classify, companyBatch, ProviderRateLimit} from "./model.ts";
import currentStatus from "./fixtures/company-current-status.json" with {type:"json"};
import heldOut from "./fixtures/heldout-company.json" with {type:"json"};

const row=(i:number,s:string,e?:unknown[],c=0)=>({i,a:[e===undefined?{c,s}:{c,s,e}]});
type Reply = {d?:unknown[]} | "invalid JSON" | "truncated" | number;
function mockProvider(t: TestContext, respond:(ids:number[],attempt:number,payload:any)=>Reply) {
  const old = process.env.LLM_API_KEY;
  process.env.LLM_API_KEY = "test";
  t.after(()=>{if(old === undefined) delete process.env.LLM_API_KEY; else process.env.LLM_API_KEY=old;});
  const sent:number[][] = [];
  t.mock.method(globalThis,"fetch",async (_url:string, init:RequestInit)=>{
    const body = JSON.parse(String(init.body));
    const payload = JSON.parse(body.messages[1].content);
    assert.ok(body.max_completion_tokens > 0);
    assert.equal(payload.columns[0],"id");
    const ids = payload.rows.map(([id]:[number])=>id);
    sent.push(ids);
    const reply=respond(ids,sent.length,payload);
    if(typeof reply === "number") return new Response(null,{status:reply, headers:{"retry-after":"60"}});
    return Response.json({choices:[{finish_reason:reply==="truncated"?"length":"stop",
      message:{content:reply === "invalid JSON" ? "!" : JSON.stringify(reply)}}]});
  });
  return sent;
}

test("duplicate IDs, invalid codes and ungrounded evidence retry only unresolved IDs",async t=>{
  const sent = mockProvider(t,(ids,n)=>n===1 ? {d:[row(0,"S"),row(1,"C"),row(1,"S"),row(2,"INVALID"),row(3,"S",["invented"])]} :
    {d:ids.map(id=>row(id,"C"))});
  const accepted:number[][]=[];
  assert.deepEqual(await classify("Research",["Conducts market research","Sells office chairs","Operates a bakery","Runs a factory"]
    .map(description=>({"Company Description":description})),true,
    async rows=>{accepted.push(rows.map(r=>r.index));}),["fit","no_fit","no_fit","no_fit"]);
  assert.deepEqual(sent,[[0,1,2,3],[1,2,3]]);
  assert.deepEqual(accepted,[[0],[1,2,3]]);
});

test("valid rows reach the checkpoint before a later provider rate limit",async t=>{
  const saved:number[]=[];
  mockProvider(t,(_,n)=>n===1?{d:["0|M"]}:429);
  await assert.rejects(()=>classify("Director",[{Title:"Intern"},{Title:"Director"}],false,
    async rows=>{saved.push(...rows.map(r=>r.index));}),ProviderRateLimit);
  assert.deepEqual(saved,[0]);
});

test("context errors and malformed output shrink batches and terminate",async t=>{
  const sent = mockProvider(t,(ids,n)=>n===1?413:n===2?"invalid JSON":{d:ids.map(id=>id+"|M")});
  assert.deepEqual(await classify("Director",Array.from({length:4},()=>({Title:"Intern"}))),Array(4).fill("no_fit"));
  assert.deepEqual(sent,[[0,1,2,3],[0,1],[0],[1],[2,3]]);
});

test("unknown evidence remains unresolved while other valid decisions are saved",async t=>{
  const sent = mockProvider(t,()=>({d:["0|U","1|M"]}));
  const saved:number[]=[];
  await assert.rejects(()=>classify("Director",[{}, {Title:"Intern"}],false,
    async rows=>{saved.push(...rows.map(r=>r.index));}),/Insufficient evidence/);
  assert.deepEqual(saved,[1]);
  assert.equal(sent.length,1);
});

test("company reply validation exhaustion never checkpoints uncertainty",async t=>{
  const sent=mockProvider(t,()=>({d:["0|INVALID"]}));
  let uncertain=0;
  await assert.rejects(()=>classify("Company must sell software",[{description:"Subscription software"}],true,
    undefined,undefined,async rows=>{uncertain+=rows.length;}),/Incomplete model batch after bounded retries/);
  assert.equal(uncertain,0);
  assert.deepEqual(sent,[[0],[0],[0]]);
});

test("a provider timeout remains an operational error",async t=>{
  const original=process.env.LLM_API_KEY;
  process.env.LLM_API_KEY="test";
  t.after(()=>{if(original===undefined) delete process.env.LLM_API_KEY;else process.env.LLM_API_KEY=original;});
  t.mock.method(globalThis,"fetch",async ()=>{throw new DOMException("Request timed out","TimeoutError");});
  let uncertain=0;
  await assert.rejects(()=>classify("Company must sell software",[{description:"Subscription software"}],true,
    undefined,undefined,async rows=>{uncertain+=rows.length;}),{name:"TimeoutError"});
  assert.equal(uncertain,0);
});

test("the input budget splits long descriptions without clipping evidence",async t=>{
  const old = process.env.SCORING_REQUEST_TOKENS;
  process.env.SCORING_REQUEST_TOKENS="1000";
  t.after(()=>{if(old===undefined) delete process.env.SCORING_REQUEST_TOKENS;else process.env.SCORING_REQUEST_TOKENS=old});
  const sent = mockProvider(t,ids=>({d:ids.map(id=>row(id,"S"))}));
  const items=Array.from({length:4},()=>({description:"x".repeat(1500)+" primary research"}));
  assert.deepEqual(await classify("Study providers",items,true),Array(4).fill("fit"));
  assert.deepEqual(sent,[[0],[1],[2],[3]]);
});

test("legacy company quotes reproduce the sanitized failure and only those eight rows are retried",async t=>{
  const warnings=t.mock.method(console,"warn",()=>{});
  const sent=mockProvider(t,(ids,attempt)=>({d:attempt===1
    ? [...ids.slice(0,8).map(id=>id+"|F|paraphrased activity"),row(8,"U")]
    : ids.map(id=>row(id,"S"))}));
  const uncertain:number[]=[];
  const result=await classify("Require companies that operate water-treatment plants.",
    Array.from({length:9},(_,id)=>({"Company Description":id===8?"Public utility":"Operates two water-treatment plants"})),
    true,undefined,undefined,async ids=>{uncertain.push(...ids);});
  assert.deepEqual(result,Array(8).fill("fit"));
  assert.deepEqual(uncertain,[8]);
  assert.deepEqual(sent[1],[0,1,2,3,4,5,6,7]);
  assert.deepEqual(warnings.mock.calls.map(call=>call.arguments[2]),[{invalid_entry:8,missing_id:8}]);
});

test("current-state calibration preserves reviewed outcomes through the company scorer",async t=>{
  const decisions=["C","C","C","U","S","U"];
  const sent=mockProvider(t,(ids,_attempt,payload)=>{
    assert.equal(payload.rubric,currentStatus.rubric);
    assert.deepEqual(payload.rows, currentStatus.cases.map(([description],i)=>[i,description]));
    return {d:ids.map(i=>row(i,decisions[i]))};
  });
  const outcomes:string[]=[];
  await classify(currentStatus.rubric,currentStatus.cases.map(([description])=>({"Company Description":description})),true,
    async rows=>{for (const {index,verdict} of rows) outcomes[index]=verdict;},undefined,
    async ids=>{for (const id of ids) outcomes[id]="unknown";},{headcount:[],geography:[],businessEvidence:true});
  assert.deepEqual(outcomes,currentStatus.cases.map(([,expected])=>expected));
  assert.deepEqual(sent,[[0,1,2,3,4,5]]);
});

test("held-out business evidence and mandatory criteria reject malformed assessments",async t=>{
  const warnings=t.mock.method(console,"warn",()=>{});
  const rubric="Requires an operator of municipal water-treatment plants under an active concession. Equipment suppliers alone are excluded.";
  const items=heldOut.map(([description,count,country])=>({"Company Description":description,
    "Company Employee Count":count,"Company Country":country,"Company Name":"Held-out example"}));
  const groundTruth=heldOut.map(([, , , verdict])=>verdict==="unknown"?undefined:verdict);
  const sent=mockProvider(t,(ids,attempt,payload)=>{
    assert.equal(payload.rubric,rubric);
    assert.equal(payload.open,undefined);
    assert.equal(payload.criteria,undefined);
    assert.deepEqual(payload.columns,["id","Company Description"]);
    if (attempt===1) return {d:[row(0,"S"),row(1,"S",["0.1"]),row(2,"S",[4]),
      row(3,"S"),row(4,"S",undefined,2),row(5,"S",[8])]};
    if (attempt===2) return {d:[row(1,"C"),row(2,"U"),row(4,"S"),{i:5,a:[...row(5,"S").a,...row(5,"C").a]}]};
    return {d:ids.map(id=>row(id,"C"))};
  });
  const observed:(string|undefined)[]=Array(heldOut.length);
  const unknown:number[]=[];
  await classify(rubric,items,true,async rows=>{for(const row of rows) observed[row.index]=row.verdict;},undefined,
    async ids=>{unknown.push(...ids);},{headcount:["100-200"],geography:["Canada"],businessEvidence:true});
  assert.deepEqual(Array.from(observed),groundTruth);
  assert.deepEqual(unknown.sort(),[2,3,4]);
  assert.deepEqual(sent,[[0,1,2,3,4,5],[1,2,4,5],[5]]);
  assert.deepEqual(warnings.mock.calls.map(call=>call.arguments[2]),[
    {malformed_assessment_structure:3,unknown_criterion_id:1},
    {unexpected_assessment_count:1},
  ]);
});

test("local IDs cannot cite another company, identity, firmographics or an empty field for semantic evidence",()=>{
  const batch=companyBatch("Requires operating plants AND (a concession OR a municipal mandate)",[
    {"Company Name":"First","Company Description":"","Company Country":"Canada"},
    {"Company Name":"Second","Company Description":"Operates plants","Company Country":"Canada"},
  ],{headcount:[],geography:["Canada"],businessEvidence:true});
  for (const s of ["S","C"]) for (const e of [[1],[2],[3],[0],[4],["1.2"],["2"],[1.5],[],[2,3]]) {
    assert.equal(batch.validate({d:[row(0,s,e)]},()=>{}).size,0);
  }
  assert.equal(batch.validate({d:[row(0,"S")]},()=>{}).size,0);
  for (const d of [[row(1,"S"),row(1,"U")],[row(8,"S",[2])],[row(1,"S",[2],1)]])
    assert.equal(batch.validate({d},()=>{}).size,0);
  assert.equal(batch.validate({d:[row(0,"S",[1])]},()=>{},[batch.rows[1]]).size,0);
  assert.deepEqual([...batch.validate({d:[row(1,"S"),row(0,"U")]},assert.fail)],[[1,"fit"],[0,"unknown"]]);
});

test("mixed rows require explicit citations only when the source is ambiguous",()=>{
  const rubric="Requires an operator AND (a current license OR a municipal mandate)";
  const batch=companyBatch(rubric,[
    {"Company Description":"Operates plants","Company Name":"Private name","Company Country":"Canada"},
    {"Company Description":"Operates plants","Company Product and Services":"Licensed treatment","Company Country":"Canada"},
    {"Company Industry":"Utilities"},
  ],{headcount:[],geography:["Canada"],businessEvidence:true});
  assert.deepEqual(batch.payload(),{rubric,columns:["id","Company Description","Company Product and Services","Company Industry"],
    rows:[[0,"Operates plants",null,null],[1,"Operates plants","Licensed treatment",null],[2,null,null,"Utilities"]]});
  const validate=(...d:ReturnType<typeof row>[])=>batch.validate({d},()=>{});
  assert.deepEqual([...validate(row(0,"S",[]),row(1,"S",[1,2]))],[[0,"fit"],[1,"fit"]]);
  for (const s of ["S","C"]) {
    assert.equal(validate(row(0,s,[2]),row(1,s,[]),row(2,s,[])).size,0);
    assert.equal(validate(row(1,s,[1,4])).size,0);
  }
  assert.equal(validate(row(0,"U",[])).get(0),"unknown");
});

test("a semantic contradiction survives missing facts, and uncertainty never supplies support",()=>{
  const batch=companyBatch("Requires municipal operators",[
    {"Company Description":"Only supplies hardware","Company Country":"Canada"},
    {"Company Description":"Only supplies hardware","Company Country":"France"},
  ],{headcount:["100-200"],geography:["Canada"],businessEvidence:true});
  assert.deepEqual([...batch.validate({d:[row(0,"C"),row(1,"U")]},assert.fail)],[[0,"no_fit"],[1,"no_fit"]]);
  for (const s of ["S","U"]) assert.equal(batch.validate({d:[row(0,s)]},()=>{}).get(0),"unknown");
});

test("confirmed mandatory mismatches survive other missing facts and partial provider failures",async t=>{
  const saved:number[]=[];
  const sent=mockProvider(t,()=>429);
  await assert.rejects(()=>classify("Operate plants under concession",[
    {"Company Employee Count":"","Company Country":"France"},{"Company Employee Count":"140","Company Country":"Canada"},
  ],true,async rows=>{saved.push(...rows.map(r=>r.index));},undefined,undefined,
  {headcount:["100-200"],geography:["Canada"],businessEvidence:true}),ProviderRateLimit);
  assert.deepEqual(sent,[[1]]);
  assert.deepEqual(saved,[0]);
});

test("a truncated company completion is diagnosed without recording lead uncertainty",async t=>{
  const warnings=t.mock.method(console,"warn",()=>{});
  mockProvider(t,()=>"truncated");
  await assert.rejects(()=>classify("Sell software",[{"Company Description":"Sells software"}],true,
    undefined,undefined,async()=>assert.fail("truncation cannot be a lead verdict")),/truncated/);
  assert.deepEqual(warnings.mock.calls[0].arguments[2],{truncated_completion:1});
});

test("title evidence is grounded in the correct fields, and only invalid rows are retried",async t=>{
  const warnings = t.mock.method(console,"warn",()=>{});
  const sent = mockProvider(t,(_,attempt)=>attempt === 1
    ? {d:["0|F|Sales|Director","1|F|Executive|VP"]}
    : {d:["1|M"]});
  assert.deepEqual(await classify("Director of Sales or VP of Strategy",[
    {Title:"Sales Director",Department:"Sales",Seniority:"Director"},
    {Title:"Research VP",Department:"Research",Seniority:"VP"},
  ]),["fit","no_fit"]);
  assert.deepEqual(sent,[[0,1],[1]]);
  assert.deepEqual(warnings.mock.calls[0].arguments,["Model response validation","title",{invalid_evidence:1}]);
});

test("positional title payload preserves sparse metadata and the reviewed rubric",async t=>{
  const old = process.env.LLM_API_KEY;
  process.env.LLM_API_KEY = "test";
  t.after(()=>{if(old === undefined) delete process.env.LLM_API_KEY; else process.env.LLM_API_KEY=old;});
  const rubric = "(Sales AND Director) OR (Strategy AND VP). Exclude advisory roles.";
  const items:Record<string,string>[] = [{Title:"Head of Sales",Seniority:"Director"},{Title:"VP of Strategy",Department:"Strategy"}];
  t.mock.method(globalThis,"fetch",async (_url:string,init:RequestInit)=>{
    const body = JSON.parse(String(init.body));
    const payload = JSON.parse(body.messages[1].content);
    assert.equal(payload.rubric,rubric);
    assert.deepEqual(payload.columns,["id","Title","Seniority","Department"]);
    assert.deepEqual(payload.rows,[[0,"Head of Sales","Director",null],[1,"VP of Strategy",null,"Strategy"]]);
    assert.match(body.messages[0].content,/function and authority separately/);
    return Response.json({choices:[{message:{content:JSON.stringify({d:["0|F|Sales|Director","1|F|Strategy|VP"]})}}]});
  });
  assert.deepEqual(await classify(rubric,items),["fit","fit"]);
});

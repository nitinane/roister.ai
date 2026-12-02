import assert from "node:assert/strict";
import test, {type TestContext} from "node:test";
import {classify, ProviderRateLimit} from "./model.ts";

type Reply = {d?:string[]} | "invalid JSON" | number;
function mockProvider(t: TestContext, respond:(ids:number[],attempt:number)=>Reply) {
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
    const reply=respond(ids,sent.length);
    if(typeof reply === "number") return new Response(null,{status:reply, headers:{"retry-after":"60"}});
    return Response.json({choices:[{message:{content:reply === "invalid JSON" ? "!" : JSON.stringify(reply)}}]});
  });
  return sent;
}

test("duplicate IDs, invalid codes and ungrounded evidence retry only unresolved IDs",async t=>{
  const sent = mockProvider(t,(ids,n)=>n===1 ? {d:["0|F|research","1|M","1|X","2|INVALID","3|F|invented"]} : {d:ids.map(id=>id+"|M")});
  const accepted:number[][]=[];
  assert.deepEqual(await classify("Research",Array.from({length:4},()=>({activity:"research"})),true,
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

test("the input budget splits long descriptions without clipping evidence",async t=>{
  const old = process.env.SCORING_REQUEST_TOKENS;
  process.env.SCORING_REQUEST_TOKENS="1000";
  t.after(()=>{if(old===undefined) delete process.env.SCORING_REQUEST_TOKENS;else process.env.SCORING_REQUEST_TOKENS=old});
  const sent = mockProvider(t,ids=>({d:ids.map(id=>id+"|F|primary research")}));
  const items=Array.from({length:4},()=>({description:"x".repeat(1500)+" primary research"}));
  assert.deepEqual(await classify("Study providers",items,true),Array(4).fill("fit"));
  assert.deepEqual(sent,[[0],[1],[2],[3]]);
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

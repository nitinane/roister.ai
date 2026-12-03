import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import pg from "pg";
import {processNext} from "./worker.ts";

test("concurrent workspace reuse, isolation and partial checkpoints across a rate limit",
  {skip: !process.env.TEST_DATABASE_URL, timeout: 30_000}, async t => {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  assert.ok(["127.0.0.1","localhost","[::1]"].includes(url.hostname) && !url.search);
  const schema = "worker_test_" + randomUUID().replaceAll("-","");
  const admin = new pg.Pool({connectionString:url.href});
  const config = {connectionString:url.href, options:"-c search_path="+schema};
  const pool = new pg.Pool(config), metering = new pg.Pool(config);
  const originalKey = process.env.LLM_API_KEY;
  process.env.LLM_API_KEY = "mock";
  let requests = 0;
  const sent: unknown[][][] = [];
  t.mock.method(globalThis,"fetch",async (_:unknown,init:RequestInit) => {
    const {rows} = JSON.parse(JSON.parse(String(init.body)).messages[1].content);
    sent.push(rows);
    requests++;
    await new Promise(resolve=>setTimeout(resolve,20));
    if (requests === 4) return new Response(null,{status:429,headers:{"Retry-After":"120"}});
    return Response.json({choices:[{message:{content:JSON.stringify({
      d:(requests === 3 ? rows.slice(0,1) : rows).map(([id]:[number]) => ({i:id,a:[{c:0,s:"S"}]})),
    })}}]});
  });
  async function create(owner:string, names:string[]) {
    const {rows:[{id}]} = await pool.query("insert into campaigns(owner,name,status,company_prompt) values ($1,'Fixture','company',$2) returning id",
      [owner,"Require a market research company."]);
    for (const [i,name] of names.entries()) {
      await pool.query("insert into leads(campaign_id,line,original) values ($1,$2,$3)",[id,i+1,
        {"Company Name":name,"Company Website":"https://www.example.com/team","Company Industry":"market research "+name}]);
    }
    return id as string;
  }
  const tick = (id:string) => processNext(pool,null,id,metering);
  try {
    await admin.query("create schema "+schema);
    await pool.query(await readFile(new URL("./schema.sql",import.meta.url),"utf8"));
    const [a,b] = await Promise.all([create("a",["Same","Same"]),create("a",["Same"])]);
    await Promise.all([tick(a),tick(b)]);
    assert.equal(requests,1);
    const {rows:[work]} = await pool.query("select sum(cache_hits)::int hits,sum(deduplicated_inputs)::int dedup,sum(ai_evaluations)::int ai from campaign_scoring_work");
    assert.deepEqual(work,{hits:1,dedup:1,ai:1});
    await tick(await create("b",["Same"]));
    assert.equal(requests,2);
    const c = await create("a",["First","Second"]);
    assert.ok((await tick(c))!.delaySeconds>0);
    const statuses = async () => (await pool.query("select status from leads where campaign_id=$1 order by line",[c])).rows.map(r=>r.status);
    assert.deepEqual(await statuses(),["company_pass","pending"]);
    await tick(c);
    assert.equal(requests,4);
    await pool.query("update campaigns set retry_at=now()-interval '1 second' where id=$1",[c]);
    await tick(c);
    assert.deepEqual(await statuses(),["company_pass","company_pass"]);
    assert.equal(sent[4].length,1);
    assert.ok(sent[4][0].includes("market research Second"));
    const budgeted = await create("a",["New company"]);
    await pool.query("update campaigns set token_budget=0 where id=$1",[budgeted]);
    await tick(budgeted);
    const {rows:[paused]} = await pool.query("select status,resume_stage from campaigns where id=$1",[budgeted]);
    assert.deepEqual(paused,{status:"paused",resume_stage:"company"});
    assert.equal(requests,5);
  } finally {
    if (originalKey === undefined) delete process.env.LLM_API_KEY;
    else process.env.LLM_API_KEY = originalKey;
    await Promise.all([pool.end(),metering.end()]);
    await admin.query("drop schema if exists "+schema+" cascade");
    await admin.end();
  }
});

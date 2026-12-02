import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import pg from "pg";
import {BudgetExhausted, campaignUsage, meterModelCall, parseTokenBudget, reportedUsage, withCampaignUsage} from "./usage.ts";

test("campaign budgets support zero and unlimited; reject invalid and overflowing values",()=>{
  for (const value of [null,"",undefined]) assert.equal(parseTokenBudget(value),null);
  for (const value of [0,"0",25,"25"]) assert.equal(parseTokenBudget(value),Number(value));
  for (const value of [-1,Infinity,{},1.7,"  ","-10","1e5",2147483648]) assert.throws(()=>parseTokenBudget(value));
});

test("reported usage preserves missing fields and keeps reasoning separate from completion",()=>{
  assert.deepEqual(reportedUsage({prompt_tokens:12,completion_tokens:8,total_tokens:20,completion_tokens_details:{reasoning_tokens:5}}),
    {input:12,output:8,total:20,reasoning:5});
  assert.deepEqual(reportedUsage({prompt_tokens:-10,completion_tokens:0}),{input:null,output:0,total:null,reasoning:null});
});

const dbUrl = process.env.TEST_DATABASE_URL;
test("PostgreSQL reserves concurrent calls before dispatch and accounts for ambiguous failures", {skip: !dbUrl}, async ()=>{
  const url = new URL(dbUrl!);
  assert.ok(["localhost","127.0.0.1","[::1]"].includes(url.hostname) && !url.search,
    "Use a localhost test database URL without query parameters.");
  const schema = "meter_test_"+randomUUID().replaceAll("-","");
  const admin = new pg.Client({connectionString:dbUrl});
  await admin.connect();
  const pool = new pg.Pool({connectionString:dbUrl,options:"-c search_path="+schema});
  try {
    await admin.query("create schema "+schema);
    await pool.query(await readFile(new URL("./schema.sql",import.meta.url),"utf8"));
    const campaign = {id:randomUUID(),owner:"test-workspace",status:"company",token_budget:100};
    const plan = {model:"mock",estimatedInput:30,estimatedOutput:40};
    await withCampaignUsage(pool,campaign,async()=>{
      let release!:()=>void, dispatched!:()=>void;
      const admitted = new Promise<void>(r=>{dispatched=r});
      const provider = new Promise<void>(r=>{release=r});
      const first = meterModelCall(plan,async report=>{dispatched();await provider;
        report({prompt_tokens:10,completion_tokens:10,total_tokens:20,completion_tokens_details:{reasoning_tokens:4}});
      });
      await admitted;
      try { await assert.rejects(meterModelCall(plan,async()=>{assert.fail("over-budget dispatch")}),BudgetExhausted); }
      finally {release();await first}
      await assert.rejects(meterModelCall(plan,async(_,rejected)=>{rejected();throw new Error("429")}),/429/);
      await assert.rejects(meterModelCall({...plan,retry:true},async()=>{throw new Error("lost response")}),/lost response/);
      await assert.rejects(meterModelCall(plan,async()=>assert.fail("unaccounted failed request")),BudgetExhausted);
    });
    const stats = await campaignUsage(pool,campaign.id,campaign.owner);
    const [row] = stats.requests;
    assert.equal(row.requests,3);
    assert.equal(row.retries,1);
    assert.equal(Number(row.reasoning),4);
    assert.equal(Number(row.reported),20);
    assert.equal(Number(row.estimated),70);
    assert.equal(Number(row.accounted),90);
    assert.equal((await campaignUsage(pool,campaign.id,"another-workspace")).requests.length,0);
  } finally {
    await pool.end();
    await admin.query("drop schema if exists "+schema+" cascade");
    await admin.end();
  }
});

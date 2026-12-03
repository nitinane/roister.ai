import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { classify, cleanRow, companyEvidence, generatePrompts, outsideHeadcount, postCheck, preprocess, ProviderRateLimit, readCsv, titleEvidence } from "./pipeline.ts";
import {criteria, evaluateRules} from "./rules.ts";

test("rate limits preserve numeric and HTTP-date retry deadlines and default to a minute", () => {
  const now = Date.now();
  assert.ok(new ProviderRateLimit("780").retryAt.getTime() >= now + 780_000);
  const deadline = new Date(now + 90_000).toUTCString();
  assert.equal(new ProviderRateLimit(deadline).retryAt.getTime(), Date.parse(deadline));
  assert.ok(new ProviderRateLimit(null).retryAt.getTime() >= now + 60_000);
});

test("CSV records survive quoted line breaks and malformed neighbors", async () => {
  const source = [
    "\uFEFFEmail,First Name,Title,Company Name,Company Website",
    'one@acme.com,One,VP,"Acme, ""Global""',
    'Research",acme.com',
    "bad,width",
    'unclosed,"quote',
    "two@acme.com,Two,PM,Acme,acme.com",
  ];
  const results = [];
  for await (const row of readCsv(Readable.from([source.join("\r\n")]))) results.push(row);
  assert.deepEqual(results.map(r => [r.rowNumber, !!r.error]), [[2,false],[4,true],[5,true],[6,false]]);
  assert.equal(results[0].data["Company Name"], 'Acme, "Global"\nResearch');
  assert.equal(results[3].data.Email, "two@acme.com");
});

test("a null byte is isolated to its source row and column order survives bad records", async () => {
  const header = "First Name,Title,Company Name,Company Website,Email";
  const source = [header, "Amy,Director,Example\0 Ltd,example.com,amy@example.com",
    "Sam,Director,Example Ltd,example.com,sam@example.com"].join("\n");
  let columns: string[] = [];
  const rows = [];
  for await (const row of readCsv(Readable.from([source]), current => { columns = current; })) rows.push(row);
  assert.deepEqual(columns, header.split(","));
  assert.deepEqual(rows.map(row => [row.rowNumber,row.error]), [[2,"Record contains a null byte"],[3,null]]);
  assert.equal(rows[1].data.Email,"sam@example.com");
});

test("preprocessing keeps the first valid address once per campaign", () => {
  const seen = new Set<string>();
  for (const [email, expected] of [
    [" ", "blank_email"], ["a..b@acme.com","malformed_email"], ["me@-bad.com","malformed_email"],
    [" A+B@Acme.com ",null], ["a+b@acme.com","duplicate_email"],
  ] as const) assert.equal(preprocess({Email:email}, seen), expected);
});

test("personal mail exception and registrable domain matching", () => {
  for (const [email, website, expected] of [
    ["a@gmail.com","acme.com","personal_email"], ["a@gmail.com","https://www.gmail.com/team",null],
    ["a@acme.io","www.acme.co.uk",null], ["a@sales.acme.com","acme.com",null],
    ["a@else.co.uk","acme.co.uk","domain_mismatch"], ["a@acme.com","","domain_mismatch"],
    ["a@north.github.io","south.github.io","domain_mismatch"],
  ] as const) assert.equal(postCheck({Email:email, "Company Website":website}), expected);
});

test("clean export updates related columns while preserving the uploaded row", () => {
  const row = {"First Name":"🎉 Dr. Mary Ann","Last Name":"O’Neil","Full Name":"Dr. Mary Ann O’Neil",
    "Company Name":"TFWW, Inc (TForce Worldwide)","Organization":"Northwind L.L.C.",
    "Company Name for Emails":"Acme Pte., Ltd."};
  assert.deepEqual(cleanRow(row), {"First Name":"Mary","Last Name":"O’Neil","Full Name":"Mary O’Neil",
    "Company Name":"TForce Worldwide", "Organization":"Northwind","Company Name for Emails":"Acme"});
  assert.equal(row["First Name"], "🎉 Dr. Mary Ann");
  assert.equal(cleanRow({"First Name":"Jane Smith","Company Name":"Forceget - Powered by AI"})["First Name"], "Jane Smith");
  assert.equal(cleanRow({"Company Name":"Forceget - Powered by AI"})["Company Name"], "Forceget");
});

test("only company attributes and role evidence reach classification", () => {
  const description = "Background sentence. ".repeat(100)+"Operates water treatment plants.";
  const row = {Email:"person@example.com", "Full Name":"Example Person", "Company Name":"Acme",
    "Company Description":description, Title:"CTO"};
  assert.deepEqual(companyEvidence(row), {"Company Name":"Acme","Company Description":description});
  assert.deepEqual(titleEvidence(row), {Title:"CTO"});
});

test("model decisions must form a complete mapping, independent of reply order", async t => {
  const original = {key: process.env.LLM_API_KEY, model: process.env.LLM_MODEL, base: process.env.LLM_BASE_URL};
  process.env.LLM_API_KEY = "test-only";
  delete process.env.LLM_MODEL;
  delete process.env.LLM_BASE_URL;
  t.after(() => {
    for (const [key,val] of [["LLM_API_KEY",original.key],["LLM_MODEL",original.model],["LLM_BASE_URL",original.base]] as const) {
      if (val === undefined) delete process.env[key]; else process.env[key] = val;
    }
  });
  let response: unknown = {d:["1|M","0|F|Director|Director"]};
  t.mock.method(globalThis,"fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.groq.com/openai/v1/chat/completions");
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, "openai/gpt-oss-20b");
    assert.equal(body.reasoning_effort, "low");
    const input = JSON.parse(body.messages[1].content);
    if (input.profile || input.passages) {
      assert.equal(body.response_format.type, "json_schema");
      assert.equal(body.response_format.json_schema.strict, true);
      assert.ok(!JSON.stringify(input).includes("Seller pitch for regression test"));
    } else assert.deepEqual(body.response_format.json_schema.schema.required, ["d"]);
    return Response.json({choices:[{message:{content:JSON.stringify(response)}}]});
  });
  assert.deepEqual(await classify("Target directors", [{Title:"Director"},{Title:"Intern"}]), ["fit","no_fit"]);
  response = {d:["0|F|Director|Director"]};
  await assert.rejects(() => classify("rule", [{},{}]), /Incomplete/);
  const profile = "Seller: Acme. Segment: Labs. Employees: 51-200. Location: Europe. Primary: Director. Negative signal: New platform.";
  const fields = {segment:["Labs"], business:[], headcount:["51-200"], geography:["Europe"], primary:["Director"], secondary:[],
    requirements:[], disqualifiers:[], positive:[], negative:["New platform"],
    department:[], seniority:[], roleRequirements:[], roleExclusions:[]};
  response = fields;
  const prompts = await generatePrompts(profile);
  assert.match(prompts.company,/Required employee count: 51-200/);
  for (const count of [28,43,50,201,662]) assert.ok(outsideHeadcount(prompts.company,{"Company Size":String(count),"Company Employee Count":"51-200"}));
  for (const count of [51,124,200]) assert.equal(outsideHeadcount(prompts.company,{"Company Size":String(count)}),false);
  assert.equal(outsideHeadcount("Prefer large firms",{"Company Size":"3"}),false);
  response = {d:[{i:0,a:[{c:0,s:"S"}]},{i:1,a:[{c:0,s:"C"}]}]};
  assert.deepEqual(await classify(prompts.company,[{industry:"market research"},{industry:"printing services"}],true),["fit","no_fit"]);
  assert.match(prompts.company,/Unfavorable signals: New platform/);
  assert.doesNotMatch(prompts.company,/Acme|Reject when/);
  assert.match(prompts.title,/Primary buyers: Director/);
  const labeled = "COMPANY DESCRIPTION\nSeller pitch for regression test\nBEST-FIT SEGMENTS\nLabs, Retail\nDESCRIPTION\nLaboratories\nICP Summary\nSegment: Labs\n"+profile;
  response = fields;
  await generatePrompts(labeled);
  response = {...fields,business:["Seller pitch for regression test"]};
  await assert.rejects(()=>generatePrompts(labeled), /verify the extracted business/);
  response = {...fields, segment:["Software"]};
  await assert.rejects(()=>generatePrompts(profile),/verify the extracted segment/);
  response = {company:"Acme",title:"Labs"};
  await assert.rejects(()=>generatePrompts(profile),/verify the extracted/);
});

test("generated rules enforce explicit scope and preserve uncovered or conflicting source clauses", async t=>{
  const old = process.env.LLM_API_KEY;
  process.env.LLM_API_KEY = "mock";
  t.after(()=>{if(old===undefined)delete process.env.LLM_API_KEY;else process.env.LLM_API_KEY=old;});
  const empty = Object.fromEntries(Object.keys(criteria).map(key=>[key,[]]));
  let response = {...empty,headcount:["50-500"],geography:["United States","Canada"],
    primary:["Sales Manager","Sales Director","VP of Strategy"]};
  let calls = 0;
  t.mock.method(globalThis,"fetch",async ()=>{
    calls++;
    return Response.json({choices:[{message:{content:JSON.stringify(response)}}]});
  });
  const source="Firm size: 50-500. Headquarters: United States or Canada. Primary buyer: Sales Manager OR Sales Director OR VP of Strategy.";
  const scopes="Regional, national and global scope modifiers are allowed.";
  const exact="Authority levels are exact, not minimum levels.";
  const generated=await generatePrompts(source+" "+exact+" "+scopes);
  assert.equal(generated.rules?.sourceOnly,undefined);
  assert.ok(generated.title.includes(scopes) && generated.title.includes(exact));
  const title = (prompts:typeof generated,Title:string)=>evaluateRules(prompts.rules,"title",prompts.title,{Title});
  for(const role of ["Regional Sales Manager","National Sales Director","Global Sales Manager","VP of Strategy"]) {
    assert.equal(title(generated,role),"PASS",role);
  }
  assert.equal(title(generated,"VP of Sales"),"REJECT");
  assert.equal(title(generated,"Director of Strategy"),"REJECT");
  const restricted=await generatePrompts(source+" Only regional scope modifiers are allowed.");
  assert.equal(title(restricted,"Regional Sales Manager"),"PASS");
  assert.equal(title(restricted,"National Sales Director"),"REJECT");
  assert.equal(title(restricted,"Global Sales Manager"),"REJECT");
  const none=await generatePrompts(source+" Scope modifiers: none.");
  assert.equal(title(none,"Global Sales Manager"),"REJECT");
  assert.equal(title(none,"Sales Manager"),"PASS");
  const unspecified=await generatePrompts(source);
  assert.equal(unspecified.rules?.titlePolicy,undefined);
  assert.doesNotMatch(unspecified.title,/scope modifiers/i);

  response={...response,primary:["Sales Director or higher"]};
  const minimumSource="Firm size: 50-500. Headquarters: United States or Canada. Primary buyer: Sales Director or higher.";
  assert.equal(title(await generatePrompts(minimumSource),"VP of Sales"),"PASS");
  const conflicting=await generatePrompts(minimumSource+" "+exact);
  assert.equal(conflicting.rules?.sourceOnly,true);
  assert.equal(title(conflicting,"VP of Sales"),"UNCERTAIN");

  // All model quotes are valid here, but one mandatory field and an exception
  // are absent. The source remains intact and deterministic scoring defers.
  response={...response,headcount:[],primary:["Sales Manager","Sales Director","VP of Strategy"]};
  const custom=source+" Exclude advisors unless they hold an eligible operating role. Reject missing company size. Require a cloud subscription AND payroll integration.";
  const fallback=await generatePrompts(custom);
  assert.equal(fallback.rules?.sourceOnly,true);
  assert.ok(fallback.company.endsWith(custom) && fallback.title.endsWith(custom));
  assert.equal(title(fallback,"Sales Manager"),"UNCERTAIN");
  assert.equal(evaluateRules(fallback.rules,"company",fallback.company,{"Company Employee Count":"10"}),"UNCERTAIN");
  assert.equal(calls,7);
});

test("incomplete extraction preserves explicit targets across headings but rejects genuinely missing requirements", async t=>{
  const old = process.env.LLM_API_KEY;
  process.env.LLM_API_KEY = "mock";
  t.after(()=>{if(old===undefined)delete process.env.LLM_API_KEY;else process.env.LLM_API_KEY=old;});
  const empty = Object.fromEntries(Object.keys(criteria).map(key=>[key,[]]));
  let calls = 0;
  t.mock.method(globalThis,"fetch",async ()=>{
    calls++;
    return Response.json({choices:[{message:{content:JSON.stringify(empty)}}]});
  });
  for (const source of [
    "Organization eligibility\nProvide payroll software to employers.\nDecision makers\nFinance Director OR VP of Strategy.",
    "Account fit\nIndustry: Industrial manufacturers\nBuyer roles\nDirector of Sales or Sales Manager.",
    "Firmographics\nEmployees: 50-500\nTarget contacts\nChief Marketing Officer.",
  ]) {
    const prompts=await generatePrompts(source);
    assert.ok(prompts.company.endsWith(source) && prompts.title.endsWith(source));
    assert.equal(prompts.rules?.sourceOnly,true);
    assert.equal(evaluateRules(prompts.rules,"title",prompts.title,{Title:"Sales Manager"}),"UNCERTAIN");
  }
  await assert.rejects(()=>generatePrompts("Organization eligibility\nProvide payroll software to employers.\nBuyer roles\nExclude advisors."),
    /eligible buyer roles/);
  await assert.rejects(()=>generatePrompts("Company requirements\nIndustry: none\nCompanies must not employ interns.\nDecision makers\nSales Manager."),
    /prospective company requirements/);
  await assert.rejects(()=>generatePrompts("Company requirements\nContact requirements"),/company requirements and eligible buyer roles/);
  assert.equal(calls,6);
});

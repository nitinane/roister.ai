import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { classify, cleanRow, companyEvidence, generatePrompts, outsideHeadcount, postCheck, preprocess, ProviderRateLimit, readCsv, titleEvidence } from "./pipeline.ts";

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
  const row = {Email:"person@example.com", "Full Name":"Example Person", "Company Name":"Acme", Title:"CTO"};
  assert.deepEqual(companyEvidence(row), {"Company Name":"Acme"});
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
    if (JSON.parse(body.messages[1].content).profile) {
      assert.equal(body.response_format.type, "json_schema");
      assert.equal(body.response_format.json_schema.strict, true);
      assert.ok(!JSON.parse(body.messages[1].content).profile.includes("Seller pitch for regression test"));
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
  response = {d:["0|F|market research","1|M"]};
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

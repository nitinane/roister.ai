import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {randomUUID} from "node:crypto";
import {spawn} from "node:child_process";
import {readFile} from "node:fs/promises";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
import {resolve} from "node:path";
import pg from "pg";
import {criteria} from "./rules.ts";

// Small selectable-text PDF to exercise actual upload, extraction and review.
function profilePdf(text: string): Blob {
  const stream = `BT /F1 12 Tf 20 250 Td (${text}) Tj ET\n`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 650 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  for (const [i,obj] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${i+1} 0 obj\n${obj}\nendobj\n`;
  }
  const start = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map(n=>String(n).padStart(10,"0")+" 00000 n \n").join("")}`;
  pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return new Blob([pdf],{type:"application/pdf"});
}

const testDatabase = process.env.TEST_DATABASE_URL;
test("HTTP upload, qualification and legacy CSV exports preserve rows and consume zero tokens when viewed", {
  skip:!testDatabase && "Set TEST_DATABASE_URL to a disposable localhost PostgreSQL database",
  timeout:45_000,
}, async () => {
  const url = new URL(testDatabase!);
  assert.ok(["127.0.0.1","[::1]","localhost"].includes(url.hostname) && !url.search,
    "Use a loopback PostgreSQL URL with no query overrides.");
  assert.ok(["postgresql:","postgres:"].includes(url.protocol));
  const schema = "export_test_"+randomUUID().replaceAll("-","");
  const admin = new pg.Client({connectionString:url.toString()});
  await admin.connect();
  const headers = ["Email","First Name","Title","Company Name","Company Website","Company Size","Company Country","Notes"];
  const owner = "a".repeat(64);
  // Optional checkout of the pre-optimization implementation for the identical
  // fixture. The model below supports both response contracts.
  const baseline = process.env.TEST_BASELINE_DIR;
  const project = baseline ? resolve(baseline) : fileURLToPath(new URL(".",import.meta.url));
  const db = new pg.Pool({connectionString:url.toString(), options:`-c search_path=${schema}`});
  const modelRequests: string[] = [];
  let inputBytes = 0, outputBytes = 0;
  const mock = createServer(async(req,res)=>{
    let data = "";
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    const payload = JSON.parse(body.messages[1].content);
    const result = {...Object.fromEntries(Object.keys(criteria).map(k=>[k,[]])),headcount:["51-200"],geography:["Europe"],primary:["Director of Sales"]};
    const stage = payload.profile ? "prepare" : payload.records?.[0]?.attributes?.Title ? "title" : "company";
    modelRequests.push(stage);
    let decisions: unknown = result;
    if (payload.records) {
      decisions = Object.fromEntries(payload.records.map(({id,attributes}:{id:number;attributes:Record<string,string>})=>
        [id,stage === "title" ? attributes.Title === "Sales Director" ? "fit" : "no_fit" : Number(attributes["Company Size"])>=51 ? attributes["Company Size"] : ""]));
    } else if (payload.rows) decisions = {d:payload.rows.map(([id]:[number])=>id+"|U")};
    const content = JSON.stringify(decisions);
    inputBytes += Buffer.byteLength(JSON.stringify([body.messages,body.response_format]));
    outputBytes += Buffer.byteLength(content);
    res.writeHead(200,{"Content-Type":"application/json"});
    res.end(JSON.stringify({usage:{prompt_tokens:22,completion_tokens:18,total_tokens:40},
      choices:[{message:{content}}]}));
  });
  let app: ReturnType<typeof spawn> | undefined;
  try {
    await admin.query("create schema "+schema);
    await db.query(await readFile(resolve(project,"schema.sql"),"utf8"));
    mock.listen(0,"127.0.0.1");
    await once(mock,"listening");
    url.searchParams.set("options",`-c search_path=${schema}`);
    const env = {...process.env,DATABASE_URL:url.toString(),LLM_API_KEY:"synthetic-test-only",LLM_MODEL:"mock",
      LLM_BASE_URL:`http://127.0.0.1:${(mock.address() as AddressInfo).port}`,HOST:"127.0.0.1",PORT:"0",VERCEL:"",NODE_ENV:"test",
      // The test launches Node directly so no .env is loaded.
      NODE_OPTIONS:""};
    app = spawn(process.execPath,["server.ts"],{cwd:project,env,stdio:["ignore","pipe","pipe"]});
    let errors = "";
    app.stderr!.on("data",data=>{errors += data;});
    const lines = createInterface({input:app.stdout!});
    let base = "";
    for await (const line of lines) {
      const match = line.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) {base = match[0]; break;}
    }
    assert.ok(base,`Local app did not start. ${errors}`);
    const get = (path:string,init:RequestInit={}) => fetch(base+path,{...init,headers:{cookie:"workspace="+owner,...init.headers}});
    const form = new FormData();
    form.append("name","Synthetic HTTP regression");
    form.append("pdf",profilePdf("Firm size: 51-200. Headquarters: Europe. Primary buyer: Director of Sales."),"icp.pdf");
    form.append("csv",new Blob([[headers.join(","),
      'amy@lab.example,Dr. Amy,Sales Director,"Lab, Inc",lab.example,80,France,"=SUM(1,2)"',
      "ben@lab.example,Ben,Sales Analyst,Lab Inc,lab.example,80,France,not a target",
      "cam@small.example,Cam,Director of Sales,Small Ltd,small.example,12,France,too small",
      "amy@lab.example,Duplicate,Sales Director,Lab Inc,lab.example,80,France,duplicate",
      ...baseline ? [] : [
        "dee@unknown.example,Dee,Sales Director,Unknown Ltd,unknown.example,,,insufficient employer evidence",
        "eli@lab.example,Eli,,Lab Inc,lab.example,80,France,missing title",
      ],
    ].join("\r\n")],{type:"text/csv"}),"synthetic.csv");
    const upload = await get("/api/campaigns",{method:"POST",body:form});
    assert.equal(upload.status,201);
    const {id} = await upload.json();
    const path = "/api/campaigns/"+id;
    async function waitFor(status:string) {
      for (let i=0;i<160;i++) {
        const response = await get(path);
        assert.equal(response.status,200,errors);
        const c = await response.json();
        if (c.status === status) return c;
        assert.notEqual(c.status,"failed",c.error);
        await new Promise(resolve=>setTimeout(resolve,75));
      }
      assert.fail("Timed out waiting for "+status+" "+errors);
    }
    const review = await waitFor("review");
    const start = await get(path+"/start",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({company_prompt:review.company_prompt,title_prompt:review.title_prompt})});
    assert.equal(start.status,200);
    const done = await waitFor("complete");
    assert.deepEqual([done.counts.total,done.counts.duplicate,done.counts.company_fit,done.counts.company_no_fit,
      done.counts.title_fit,done.counts.title_no_fit,done.counts.qualified],
    baseline ? [4,1,2,1,1,1,1] : [6,1,3,1,1,1,1]);
    if (!baseline) {
      assert.equal(done.usage.requests.length,2);
      assert.ok(done.usage.requests.every((entry:{reported:string})=>Number(entry.reported)===40));
      assert.equal(done.counts.company_uncertain,1);
      assert.equal(done.counts.title_uncertain,1);
      for (const [status, line] of [["company_uncertain",6],["title_uncertain",7]] as const) {
        const result = await (await get(path+"/leads?status="+status)).json();
        assert.equal(result.total,1);
        assert.equal(result.rows[0].line,line);
      }
      assert.ok(done.usage.work.some((w:{local_decisions:string})=>Number(w.local_decisions)>0));
    }
    const callsBeforeReads = modelRequests.length;
    const rows = await (await get(path+"/leads?status=qualified")).json();
    assert.equal(rows.total,1);
    assert.equal(rows.rows[0].line,2);
    const expected = Buffer.from('\ufeff'+headers.map(h=>'"'+h+'"').join(",")+'\r\n"amy@lab.example","Amy","Sales Director","Lab","lab.example","80","France","\'=SUM(1,2)"\r\n');
    assert.deepEqual(Buffer.from(await (await get(path+"/export")).arrayBuffer()),expected);

    // A completed campaign from the previous schema has no rules or metering.
    // Insert only columns available before optimization; its stored CSV is authoritative.
    const {rows:[old]} = await db.query("insert into campaigns(owner,name,status,headers) values ($1,'Legacy','complete',$2) returning id",
      [owner,["Notes","Email","Company Name"]]);
    await db.query(`insert into leads(campaign_id,line,status,cleaned,company_fit,title_fit)
      values ($1,2,'qualified',$2,'fit','fit')`,[old.id,{"Notes":'said "yes"\nnext',"Email":"amy@lab.example","Company Name":"Lab"}]);
    const legacy = "/api/campaigns/"+old.id;
    const detail = await (await get(legacy)).json();
    assert.equal(detail.counts.qualified,1);
    if (!baseline) assert.deepEqual(detail.usage,{requests:[],work:[]});
    assert.deepEqual(Buffer.from(await (await get(legacy+"/export")).arrayBuffer()),
      Buffer.from('\ufeff"Notes","Email","Company Name"\r\n"said ""yes""\nnext","amy@lab.example","Lab"\r\n'));
    assert.equal((await fetch(base+legacy+"/export")).status,404);
    assert.equal(modelRequests.length,callsBeforeReads);
    assert.deepEqual(modelRequests,baseline ? ["prepare","company","title"] : ["prepare","company"]);
    console.log(JSON.stringify({implementation:baseline ? "baseline" : "optimized",modelRequests,inputBytes,outputBytes,
      labeledCompanyMatches:3,labeledTitleMatches:2,qualifiedMatches:1,work:done.usage?.work}));
  } finally {
    if (app && app.exitCode === null && app.signalCode === null) {
      const exited = once(app,"exit");
      app.kill(); await exited;
    }
    if (mock.listening) await new Promise<void>((resolve,reject)=>mock.close(err=>err?reject(err):resolve()));
    await db.end();
    try {await admin.query("drop schema if exists "+schema+" cascade");}
    finally {await admin.end();}
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {createHash,randomUUID} from "node:crypto";
import {spawn} from "node:child_process";
import {readFile} from "node:fs/promises";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
import {resolve} from "node:path";
import pg from "pg";
import {parse} from "csv-parse/sync";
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
  let owner = "a".repeat(64);
  // Optional checkout of the pre-optimization implementation for the identical
  // fixture. The model below supports both response contracts.
  const baseline = process.env.TEST_BASELINE_DIR;
  const project = baseline ? resolve(baseline) : fileURLToPath(new URL(".",import.meta.url));
  const db = new pg.Pool({connectionString:url.toString(), options:`-c search_path=${schema}`});
  const modelRequests: string[] = [];
  const qaRequests:string[] = [];
  const capturedReply = JSON.parse(await readFile(new URL("./fixtures/p11-live-criteria.json",import.meta.url),"utf8"));
  let replayLive = false;
  let sparseRecovery = false, seedHistoricalFailure = false;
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
    if (payload.profile?.includes("Fictional QA campaign")) {
      qaRequests.push(replayLive?"live replay":"paraphrase");
      decisions = replayLive ? capturedReply : {...Object.fromEntries(Object.keys(criteria).map(k=>[k,[]])),segment:["B2B SaaS companies"]};
    } else if (payload.passages) {
      qaRequests.push("grounded recovery");
      assert.match(payload.validationFailure,/segment.*entry 1.*verbatim source passage/);
      const find = (text:string) => {
        const id = Object.keys(payload.passages).find(id=>payload.passages[id].startsWith(text));
        assert.ok(id,text);
        return [id];
      };
      const empty = Object.fromEntries(Object.keys(criteria).map(k=>[k,[]]));
      decisions = seedHistoricalFailure ? {...empty,segment:["not-a-source-id"]} :
        sparseRecovery ? {...empty,disqualifiers:find("Exclude retailers"),roleExclusions:find("Exclude associate")} : {...empty,
        segment:find("Sell subscription-based software"), headcount:find("Employee count"),
        geography:find("Company headquarters"), primary:find("Sales Manager OR Sales Director"),
        disqualifiers:find("Exclude retailers"), roleExclusions:find("Exclude associate")};
    } else if (payload.rubric?.includes("Fictional QA campaign")) {
      const titleStage = payload.rubric.startsWith("For a contact");
      assert.match(payload.rubric,/Authoritative ICP source/);
      assert.match(payload.rubric,/between 50 and 500 inclusive/);
      assert.match(payload.rubric,/United States or Canada/);
      assert.match(payload.rubric,/Regional, national and global scope modifiers are allowed/);
      assert.match(payload.rubric,/unless a separate\s+explicitly eligible role is established/);
      assert.match(payload.rubric,/If a required fact is missing/);
      qaRequests.push(titleStage?"title":"company");
      decisions = {d:payload.rows.map(([id,...cells]:[number,...string[]])=>{
        const get = (name:string) => cells[payload.columns.indexOf(name)-1];
        if (titleStage) {
          const title=get("Title");
          if (!title) return id+"|U";
          return /^(?:(?:Regional|National|Global) )?(?:Sales Manager|Sales Director|Director of Sales|VP of Strategy)$/.test(title)
            ? id+"|F|"+title+"|"+title : id+"|M";
        }
        const size=get("Company Employee Count"), country=get("Company Country"), description=get("Company Description");
        if (size && (Number(size)<50||Number(size)>500) ||
            country && !["United States","Canada"].includes(country) || description?.includes("does not sell software")) return id+"|M";
        return size && country && description?.startsWith("Subscription ") ? id+"|F|"+description : id+"|U";
      })};
    } else if (payload.records) {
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
    if (!baseline) {
      const [csv,pdf] = await Promise.all([
        readFile(new URL("./fixtures/roister_test_leads.csv",import.meta.url),"utf8"),
        readFile(new URL("./fixtures/roister_test_icp.pdf",import.meta.url)),
      ]);
      async function qaCampaign(csv:string, historicalRetry=false) {
        const form = new FormData();
        form.append("name","QA fictional ICP");
        form.append("csv",new Blob([csv]),"roister_test_leads.csv");
        form.append("pdf",new Blob([pdf]),"roister_test_icp.pdf");
        const upload=await get("/api/campaigns",{method:"POST",body:form});
        assert.equal(upload.status,201);
        const api="/api/campaigns/"+(await upload.json()).id;
        async function wait(status:string) {
          for (let n=0;n<160;n++) {
            const state=await (await get(api)).json();
            if(state.status===status)return state;
            assert.notEqual(state.status,"failed",state.error);
            await new Promise(resolve=>setTimeout(resolve,75));
          }
          assert.fail("QA campaign did not reach "+status);
        }
        if (historicalRetry) {
          const failed = await wait("failed");
          assert.match(failed.error,/Passage recovery failed/);
          assert.equal(failed.resume_stage,"preparing");
          assert.equal(failed.counts.total,18);
          const id=api.split("/").at(-1);
          await db.query("update campaigns set error=$2 where id=$1",
            [id,"Could not verify the extracted segment criteria against the uploaded ICP. Retry prompt generation."]);
          seedHistoricalFailure=false;
          const retry=await get(api+"/start",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});
          assert.equal(retry.status,200);
        }
        const prompts=await wait("review");
        assert.match(prompts.company_prompt,/50 and 500 inclusive/);
        assert.match(prompts.title_prompt,/Sales Manager OR Sales Director OR VP of Strategy/);
        assert.match(prompts.title_prompt,/authority levels are exact, not minimum\s+levels/i);
        assert.match(prompts.title_prompt,/unless a separate\s+explicitly eligible role is established/);
      assert.match(prompts.title_prompt,/Regional, national and global scope modifiers are allowed/);
      const source=(await db.query("select icp_text,rules from campaigns where id=$1",[api.split("/").at(-1)])).rows[0];
      assert.ok(prompts.company_prompt.endsWith(source.icp_text) && prompts.title_prompt.endsWith(source.icp_text));
      assert.equal(source.rules.sourceOnly,true);
        const started=await get(api+"/start",{method:"POST",headers:{"Content-Type":"application/json"},
          body:JSON.stringify({company_prompt:prompts.company_prompt,title_prompt:prompts.title_prompt})});
        assert.equal(started.status,200);
        const complete=await wait("complete");
        const result=await (await get(api+"/leads")).json();
        const csvResult=await get(api+"/export");assert.equal(csvResult.status,200);
        return {counts:complete.counts,leads:result.rows,icpText:source.icp_text,
          exported:parse<Record<string,string>>(await csvResult.text(),{bom:true,columns:true})};
      }
      const exact=await qaCampaign(csv);
      assert.deepEqual([exact.counts.total,exact.counts.company_no_fit+exact.counts.title_no_fit,
        exact.counts.company_uncertain+exact.counts.title_uncertain,exact.counts.mismatch,exact.counts.qualified],[18,10,2,6,0]);
      assert.deepEqual(exact.leads.filter((r:{status:string})=>r.status==="mismatch").map((r:{line:number})=>r.line-1),[1,2,5,6,14,18]);
      assert.deepEqual(exact.leads.filter((r:{status:string})=>r.status.endsWith("_uncertain")).map((r:{line:number})=>r.line-1),[16,17]);
      assert.equal(exact.exported.length,0);
      assert.deepEqual(qaRequests,["paraphrase","grounded recovery","company","title"]);
      const withMatchingDomains=csv.replace(/^(.+?)@example\.com,([^\r\n]*),https:\/\/([\w.-]+)(\r?)$/gm,"$1@$3,$2,https://$3$4");
      const aligned=await qaCampaign(withMatchingDomains);
      assert.equal(aligned.counts.qualified,6);
      assert.equal(aligned.counts.mismatch,0);
      assert.deepEqual(aligned.exported.map((r:Record<string,string>)=>r.Email.split("@")[0]),["lead01","lead02","lead05","lead06","lead14","lead18"]);
      // Same ICP and evidence reuse the generation and all conclusive verdicts.
      assert.deepEqual(qaRequests,["paraphrase","grounded recovery","company","title","company","title"]);
      replayLive = true;
      owner = "b".repeat(64);
      qaRequests.length = 0;
      const oldDigest = createHash("sha256").update(JSON.stringify(["qualification-v2",owner,"preparing",env.LLM_BASE_URL,
        env.LLM_MODEL,"default",process.env.MODEL_MAX_OUTPUT_TOKENS || "8192","",exact.icpText])).digest("hex");
      await db.query("insert into model_cache(owner,digest,result) values ($1,$2,$3)",
        [owner,oldDigest,{company:"Old incomplete company prompt",title:"Old incomplete title prompt",rules:null}]);
      for (let run=0;run<2;run++) {
        const result = await qaCampaign(withMatchingDomains);
        assert.deepEqual([result.counts.total,result.counts.company_no_fit+result.counts.title_no_fit,
          result.counts.company_uncertain+result.counts.title_uncertain,result.exported.length],[18,10,2,6]);
      }
      assert.deepEqual(qaRequests,["live replay","company","title","company","title"]);
      replayLive=false;
      sparseRecovery=true;
      seedHistoricalFailure=true;
      owner="c".repeat(64);
      qaRequests.length=0;
      const recovered=await qaCampaign(withMatchingDomains,true);
      assert.deepEqual([recovered.counts.total,recovered.counts.company_no_fit+recovered.counts.title_no_fit,
        recovered.counts.company_uncertain+recovered.counts.title_uncertain,recovered.exported.length],[18,10,2,6]);
      assert.deepEqual(qaRequests,["paraphrase","grounded recovery","paraphrase","grounded recovery","company","title"]);
      owner="d".repeat(64);
      qaRequests.length=0;
      const fresh=await qaCampaign(withMatchingDomains);
      assert.deepEqual([fresh.counts.total,fresh.counts.company_no_fit+fresh.counts.title_no_fit,
        fresh.counts.company_uncertain+fresh.counts.title_uncertain,fresh.exported.length],[18,10,2,6]);
      assert.deepEqual(qaRequests,["paraphrase","grounded recovery","company","title"]);
    }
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

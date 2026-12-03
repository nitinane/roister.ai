import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {criteria, evaluateRules, extractedTitleDecision, structuredTitle, unresolvedPrompt, type Criteria, type Rules} from "./rules.ts";
import {cacheKey} from "./scoring-cache.ts";

const empty = Object.fromEntries(Object.keys(criteria).map(k => [k, [] as string[]])) as Criteria;
function make(values: Partial<Criteria>): Rules {
  return {version:1,company:"Approved company criteria",title:"Approved buyer criteria",criteria:{...empty,...values}};
}

test("explicit company constraints preserve inclusive boundaries and numeric counts", () => {
  const r = make({headcount:["51-100","101–200"],geography:["North America","Europe"]});
  const at = (count: string, country = "United States", band = "") => evaluateRules(r,"company",r.company,
    {"Company Size":count,"Company Employee Count":band,"Company Country":country});
  assert.equal(at("51","Germany"),"PASS");
  assert.equal(at("200","U.S.A."),"PASS");
  assert.equal(at("50","Canada","51-200"),"REJECT");
  assert.equal(at("201"),"REJECT");
  assert.equal(at("55","India"),"REJECT");
  assert.equal(at("51-200"),"PASS");
  assert.equal(at("20-100"),"UNCERTAIN");
  assert.equal(at("55","Atlantis"),"UNCERTAIN");
  assert.equal(at("",""),"UNCERTAIN");
  assert.equal(at("55","United States","300"),"UNCERTAIN");
});

test("unknown, malformed, custom and semantic company rules stay with the evaluator", () => {
  const r = make({segment:["Consulting"],business:["Primary research services"],headcount:["51-200"],disqualifiers:["No budget"]});
  const row = {"Company Size":"100","Company Industry":"Consulting"};
  assert.equal(evaluateRules(r,"company",r.company,row),"UNCERTAIN");
  assert.equal(evaluateRules(r,"company","Edited: permit companies of any size",{"Company Size":"30"}),"UNCERTAIN");
  assert.equal(evaluateRules(null,"company",r.company,row),"UNCERTAIN");
  assert.equal(evaluateRules({...r,criteria:{}}, "company",r.company,row),"UNCERTAIN");
  for (const headcount of [["51-200 preferred"],["150-50"],["100+"],["51-100","unless EU"]]) {
    const rules = make({headcount});
    assert.equal(evaluateRules(rules,"company",rules.company,{"Company Size":"3"}),"UNCERTAIN");
  }
  const conditional = make({headcount:["51-200"],requirements:["Except firms with government contracts"]});
  assert.equal(evaluateRules(conditional,"company",conditional.company,{"Company Size":"10"}),"UNCERTAIN");
});

test("role aliases preserve function and authority; conflicting and composite evidence remains unresolved", () => {
  const r = make({primary:["Chief Marketing Officer","Director of Sales"],secondary:["VP of Strategy","Sales Manager"]});
  const check = (Title: string, Department = "", Seniority = "") => evaluateRules(r,"title",r.title,{Title,Department,Seniority});
  for (const title of ["C.M.O.","Sales Director","Director, Sales","VP Strategy","Manager of Sales","Sales Mgr.","President and CMO"])
    assert.equal(check(title),"PASS",title);
  for (const title of ["Finance Director","Sales Analyst","Marketing Intern","Intern","Associate Director of Sales","Sales Operations Manager"])
    assert.equal(check(title),"REJECT",title);
  for (const title of ["","Adviser to the CMO","Director"])
    assert.equal(check(title),"UNCERTAIN",title);
  assert.equal(check("Director of Sales","Finance"),"UNCERTAIN");
  assert.equal(check("Director of Sales","Sales","Intern"),"UNCERTAIN");
  assert.equal(check("Director","Sales","Director"),"PASS");
  assert.equal(check("VP Strategy","Strategy","Vice President"),"PASS");
  assert.equal(evaluateRules(r,"title",r.title+"\nAlso require EMEA responsibility",{Title:"CMO"}),"UNCERTAIN");
});

test("role exclusions, additional rules, explicit seniority and department conditions survive local scoring", () => {
  const check = (values: Partial<Criteria>, Title: string) => {
    const r = make(values);
    return evaluateRules(r,"title",r.title,{Title});
  };
  assert.equal(check({primary:["Director"],roleExclusions:["Sales Director"]},"Director of Sales"),"REJECT");
  assert.equal(check({primary:["Director"],roleExclusions:["Consultants overseeing directors"]},"Director of Sales"),"UNCERTAIN");
  assert.equal(check({primary:["CMO"],roleRequirements:["With regional purchasing authority"]},"CMO"),"UNCERTAIN");
  assert.equal(check({primary:["Director of Sales, Europe only"]},"Director of Sales"),"UNCERTAIN");
  assert.equal(check({seniority:["manager"],department:["Sales"]},"Sales Manager"),"PASS");
  assert.equal(check({seniority:["manager"],department:["Sales"]},"Marketing Manager"),"REJECT");
  assert.equal(check({seniority:["director or higher"],department:["Sales"]},"Director of Sales"),"UNCERTAIN");
});

test("sales and strategy roles require matching function and authority under the reviewed ICP", () => {
  const r = make({primary:["Chief Marketing Officer","Director of Sales"],secondary:["VP of Strategy","Sales Manager"]});
  for (const [Title,Department,Seniority,expected] of [
    ["Director of Strategic Partnerships","Strategy","Director","REJECT"],
    ["Director of Sales","Sales","Director","PASS"],
    ["VP of Strategy","Strategy","VP","PASS"],
    ["Director of Strategy","Strategy","Director","REJECT"],
    ["Head of Sales","Sales","","UNCERTAIN"],
    ["Associate Director of Sales","Sales","Director","REJECT"],
    ["Assistant to the Sales Director","Sales","","REJECT"],
    ["VP of Partnerships and Sales","Partnerships","VP","REJECT"],
    ["President and CMO","Finance","Director","UNCERTAIN"],
  ]) assert.equal(evaluateRules(r,"title",r.title,{Title,Department,Seniority}),expected,Title);
  const partnerships = make({primary:["Director of Partnerships"]});
  assert.equal(evaluateRules(partnerships,"title",partnerships.title,{Title:"Director of Strategic Partnerships"}),"PASS");
  assert.equal(evaluateRules(partnerships,"title",partnerships.title,{Title:"Director of Strategy"}),"REJECT");
  const compound = make({primary:["Director of Sales and Strategy"]});
  assert.equal(evaluateRules(compound,"title",compound.title,{Title:"Director of Sales"}),"UNCERTAIN");
});

test("scope, paired compound roles and exact versus minimum authority follow the approved ICP",()=>{
  const r = make({primary:["Director of Sales or VP of Strategy","Sales Manager"]});
  const check = (Title:string, rule=r) => evaluateRules(rule,"title",rule.title,{Title});
  for (const title of ["Regional Sales Manager","Regional Director of Sales","Sales Manager and VP of Partnerships"])
    assert.equal(check(title),"PASS");
  for (const title of ["Associate Sales Director","Assistant to the Sales Manager","VP of Sales and Director of Strategy","VP of Partnerships and Sales"])
    assert.equal(check(title),"REJECT");
  assert.equal(check("VP of Sales",make({primary:["Director of Sales"]})),"REJECT");
  assert.equal(check("VP of Sales",make({primary:["Director of Sales or higher"]})),"PASS");
  assert.equal(check("Global Sales Director",make({primary:["Regional Sales Director"]})),"REJECT");
  assert.equal(check("Sales Director",make({primary:["Regional Sales Director"]})),"UNCERTAIN");
  assert.equal(check("VP of Partnerships and Sales",make({primary:["VP of Sales"]})),"PASS");
  const custom = make({primary:["Director of Sales"],roleRequirements:["AND oversees partner sourcing OR leads the launch"]});
  assert.equal(structuredTitle(custom,custom.title),null);
  assert.equal(structuredTitle(r,r.title+" with custom instructions"),null);
  assert.equal(structuredTitle(make({primary:["Director of Sales and VP of Strategy"]}),r.title),null);
});

test("fact proposals validate full role spans and cannot drop modifiers or mix authority",()=>{
  const r = make({primary:["Director of Sales","VP of Strategy"]});
  const item = {Title:"Deputy Director of Sales | VP of Partnerships",Department:"Sales",Seniority:"Director"};
  assert.equal(extractedTitleDecision(r,item,["Deputy Director of Sales","VP of Partnerships"]),"REJECT");
  assert.equal(extractedTitleDecision(r,item,["Director of Sales","VP of Partnerships"]),"UNCERTAIN");
  assert.equal(extractedTitleDecision(r,item,["Deputy Director of Sales"]),"UNCERTAIN");
  assert.equal(extractedTitleDecision(r,{...item,Title:"VP of Sales · Director of Strategy",Seniority:"VP"},["VP of Sales","Director of Strategy"]),"REJECT");
  assert.equal(extractedTitleDecision(r,{...item,Title:"Regional Director of Sales | VP of Partnerships"},["Regional Director of Sales","VP of Partnerships"]),"PASS");
});

test("only shared, resolved criteria are removed from the semantic batch prompt", () => {
  const r = make({segment:["Market research"],geography:["Europe"],headcount:["51-200"]});
  const size = "Required employee count: 51-200. Use the numeric headcount when available; it takes precedence over a size band.";
  const place = "Required company location: Europe";
  r.company = ["Target segment: Market research",size,place].join("\n");
  const row = {"Company Size":"80","Company Country":"Germany"};
  assert.equal(unresolvedPrompt(r,"company",r.company,[row]),"Target segment: Market research");
  assert.equal(unresolvedPrompt(r,"company",r.company,[row,{"Company Size":"80"}]),"Target segment: Market research\n"+place);
  const edited = r.company + "\nUnless the country is excluded.";
  assert.equal(unresolvedPrompt(r,"company",edited,[row]),edited);
});

test("new prompt and title policies miss old keys while company keys remain reusable", () => {
  const url = (process.env.LLM_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/+$/, "");
  const model = process.env.LLM_MODEL || "openai/gpt-oss-20b";
  const reasoning = url === "https://api.groq.com/openai/v1" && ["openai/gpt-oss-20b","openai/gpt-oss-120b"].includes(model)
    ? "low" : "default";
  const legacy = (stage:string,version="qualification-v2") => createHash("sha256").update(JSON.stringify([version,"owner",stage,url,
    model,reasoning,process.env.MODEL_MAX_OUTPUT_TOKENS || "8192","rubric",["evidence"]])).digest("hex");
  assert.equal(cacheKey("owner","company","rubric",["evidence"]),legacy("company"));
  assert.notEqual(cacheKey("owner","preparing","rubric",["evidence"]),legacy("preparing"));
  assert.notEqual(cacheKey("owner","preparing","rubric",["evidence"]),legacy("preparing","prompts-v3"));
  assert.notEqual(cacheKey("owner","title","rubric",["evidence"]),legacy("title"));
});

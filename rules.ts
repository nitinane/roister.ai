import type {LeadRow} from "./pipeline.ts";

export const criteria = {
  segment: "Active target industry or business segment only.",
  business: "Required prospect activity or services.",
  headcount: "Mandatory employee counts or bands. Keep qualifiers and exceptions. Size preferences belong in positive.",
  geography: "Allowed company headquarters locations. Keep qualifiers and exceptions.",
  requirements: "Other mandatory company inclusion rules and any exceptions.",
  disqualifiers: "Explicit company exclusion conditions.",
  positive: "Favorable but optional company signals.",
  negative: "Unfavorable but optional company signals.",
  primary: "Primary eligible buyer titles.",
  secondary: "Secondary eligible buyer titles.",
  department: "Mandatory buyer departments, only when explicitly required independently of the title.",
  seniority: "Mandatory buyer seniority levels, only when independently required.",
  roleRequirements: "Any other requirements or exceptions for the contact.",
  roleExclusions: "Explicitly excluded job titles or other contact exclusions.",
} as const;

export type Criteria = Record<keyof typeof criteria, string[]>;
export type Rules = { version: 1; company: string; title: string; criteria: Criteria;
  sourceOnly?: true;
  titlePolicy?: {preferExplicitCompound?:boolean; headUsesSeniority?:boolean; rejectMissingEvidence?:boolean; allowedScopes?:string[]} };
type Stage = "company" | "title";
type Decision = "PASS" | "REJECT" | "UNCERTAIN";
const keys = Object.keys(criteria) as (keyof Criteria)[];

function verified(value: unknown, stage: Stage, prompt: string): value is Rules {
  const r = value as Partial<Rules> | null;
  return r?.version === 1 && !r.sourceOnly && typeof prompt === "string" && prompt === r[stage] &&
    keys.every(k => Array.isArray(r.criteria?.[k]) && r.criteria[k].every(s => typeof s === "string" && !!s.trim()));
}

function parts(values: string[]) {
  return values.flatMap(v => v.split(/[,;]/)).map(v => v.trim());
}

function interval(s: string) {
  const m = s.match(/^(\d+)(?:\s*[-–—]\s*(\d+))?$/);
  if (!m) return null;
  const lo = Number(m[1]), hi = Number(m[2] ?? m[1]);
  return lo <= hi && Number.isSafeInteger(hi) ? {lo, hi} : null;
}

export function employeeDecision(required: string[], item: LeadRow): Decision {
  if (!required.length) return "PASS";
  const bands = parts(required).map(interval);
  if (!bands.every(b => b !== null)) return "UNCERTAIN";
  const observed = [item["Company Size"],item["Company Employee Count"]].filter(Boolean).map(s => interval(s.trim()));
  const counts = observed.filter(b => b && b.lo === b.hi);
  // The supplied size band may be an estimate; an exact headcount takes precedence.
  const values = counts.length ? counts : observed;
  const value = values[0];
  if (!value || !values.every(b => b?.lo === value.lo && b.hi === value.hi)) return "UNCERTAIN";
  if (bands.every(b => b.hi < value.lo || b.lo > value.hi)) return "REJECT";
  let covered = value.lo - 1;
  for (const b of bands.sort((a,b) => a.lo-b.lo)) {
    if (b.lo <= covered + 1) covered = Math.max(covered, b.hi);
  }
  return covered >= value.hi ? "PASS" : "UNCERTAIN";
}

function key(s: string) {
  return s.normalize("NFKC").toLowerCase().replace(/\./g,"").replace(/[-–—_,]/g," ").replace(/\s+/g," ").trim();
}

// Countries with uncontroversial region membership. Other locations remain semantic.
const regions: Record<string,string[]> = {
  "north america": ["united states","canada","mexico"],
  europe: ["united kingdom","ireland","france","germany","italy","spain","portugal","belgium","netherlands","luxembourg","austria","switzerland","denmark","sweden","norway","finland","iceland","poland","czechia","slovakia","slovenia","croatia","greece","hungary","romania","bulgaria","estonia","latvia","lithuania","ukraine"],
  asia: ["india","china","japan","singapore","indonesia","vietnam","thailand","south korea","malaysia"],
  oceania: ["australia","new zealand"],
  africa: ["south africa","egypt","kenya","nigeria"],
  "south america": ["brazil","argentina","colombia","chile","peru"],
};
const places = new Map(Object.entries(regions).flatMap(([region,countries]) => countries.map(country => [country,region] as const)));
const aliases = new Map([["us","united states"],["usa","united states"],["united states of america","united states"],["uk","united kingdom"],["czech republic","czechia"]]);

function locationDecision(required: string[], item: LeadRow): Decision {
  if (!required.length) return "PASS";
  function place(s: string) { const k = key(s); return aliases.get(k) ?? k; }
  const country = place(item["Company Country"] ?? "");
  const region = places.get(country);
  if (!region) return "UNCERTAIN";
  const allowed = required.flatMap(v => v.split(/\s+or\s+|[,;]/i)).map(place);
  if (allowed.includes(country) || allowed.includes(region)) return "PASS";
  return allowed.every(v => Object.hasOwn(regions,v) || places.has(v)) ? "REJECT" : "UNCERTAIN";
}

// Match whole designations; modifiers such as "assistant", "advisory" or "operations"
// can change authority or function and must survive normalization.
const levels = new Map(Object.entries({
  chief:"chief", "c suite":"chief", "c level":"chief", cxo:"chief", cmo:"chief",
  vp:"vp", "vice president":"vp", director:"director", manager:"manager",
  analyst:"analyst", intern:"intern", internship:"intern",
  president:"president",
}));
const departments = new Map([
  ...["marketing","strategy","sales","finance","engineering","operations","technology","research","human resources",
    "partnerships","business development","sales operations"].map(value=>[value,value] as const),
  ["strategic partnerships","partnerships"],
]);
const authorityPattern = "vice president|director|manager|analyst|intern|president";
type Role = {level:string; department?:string; scope?:string; minimum?:boolean};
function role(value: string): Role | null {
  const title = key(value).replace(/\bvp\b/g, "vice president").replace(/\bmgr\b/g,"manager").replace(/\bdir\b/g,"director");
  const scoped = /^(regional|national|global) (.+)$/.exec(title);
  if (scoped) {
    const base = role(scoped[2]);
    return base && !base.scope ? {...base,scope:scoped[1]} : null;
  }
  const modifier = /^(assistant to(?: the)?|associate|assistant|deputy) (.+)$/.exec(title);
  if (modifier) {
    const base = role(modifier[2]);
    return base ? {...base,level:(modifier[1].startsWith("assistant to") ? "assistant to" : modifier[1])+" "+base.level} : null;
  }
  const chief: Record<string,string> = {cmo:"marketing",cfo:"finance",cto:"technology",coo:"operations"};
  if (Object.hasOwn(chief,title)) return {level:"chief",department:chief[title]};
  if (["intern","analyst","manager","director","vice president","president"].includes(title)) return {level:levels.get(title)!};
  let m = title.match(/^chief (marketing|finance|financial|technology|operating|strategy) officer$/);
  if (m) return {level:"chief",department:({financial:"finance",operating:"operations"} as Record<string,string>)[m[1]] ?? m[1]};
  m = title.match(new RegExp("^("+authorityPattern+")(?: of)? (.+)$"));
  const reversed = title.match(new RegExp("^(.+?) ("+authorityPattern+")$"));
  const level = m?.[1] ?? reversed?.[2], department = m?.[2] ?? reversed?.[1];
  const businessFunction = department && departments.get(department);
  if (!level || !businessFunction) return null;
  return {level:levels.get(level)!,department:businessFunction};
}

function titleRoles(value:string): Role[] | null {
  const single = role(value);
  if (single) return [single];
  const fragments = value.split(/\s+(?:and|&)\s+|\s*[/;&+]\s*/i);
  if (fragments.length < 2) return null;
  const named = fragments.map(role);
  if (named.every(r=>r!==null)) return named;
  const [first,...rest] = named;
  const shared = fragments.slice(1).map(s=>departments.get(key(s)));
  // Share an explicitly prefixed authority only with recognized bare functions.
  const prefix = new RegExp("^(?:"+authorityPattern+"|vp)(?: of)? ","i");
  if (first?.department && prefix.test(fragments[0]) && rest.every(r=>r===null) && shared.every(Boolean)) {
    return [first,...shared.map(department=>({...first,department}))];
  }
  return null;
}

const hierarchy = ["intern","analyst","manager","director","vp","chief"];
function requirement(value:string) {
  const minimum = /\s+or higher$/i.test(value);
  const base = role(value.replace(/\s+or higher$/i,""));
  return base && (!minimum || hierarchy.includes(base.level)) ? {...base,minimum} : null;
}
function alternatives(values:string[]) {
  return values.flatMap(value=>{
    const single = requirement(value);
    if (single) return [single];
    const list = parts([value]).flatMap(s=>s.split(/\s+or\s+(?!higher\b)/i)).map(requirement);
    return list.every(Boolean) ? list : [null];
  });
}

// An incomplete model summary can still be usable when the original document
// explicitly identifies its targets. These checks establish presence only;
// they do not extract restrictions or authorize deterministic scoring.
export function sourceTargets(source:string) {
  const companyHeading = /^(?:(?:ideal|target|eligible|prospective)\s+)?(?:compan(?:y|ies)|organi[sz]ations?|employers?|accounts?|businesses|firmographics?)(?:\s+(?:requirements?|criteria|eligibility|fit|profile|targets?))?$/i;
  const roleHeading = /^(?:(?:primary|secondary|target|eligible|ideal)\s+)?(?:contacts?|buyers?|decision[ -]makers?|job titles?|roles?|buyer roles?|buyer personas?)(?:\s+(?:requirements?|criteria|eligibility|fit|profile|targets?|titles?|roles?))?$/i;
  const companyDetail = /^(?:industry|sector|business model|firm size|headquarters|employees|employee count|headcount|company size|location):\s*\S/i;
  const companyStatement = /^(?:sell|provide|offer|operate|manufacture|develop|build|serve)\s+\S|^(?:company|companies|organi[sz]ations?|employers?)\s+.*\b(?:must|are|have|with)\b|^(?:employee count|headquarters)\s+must\b/i;
  const positive = (text:string) => !/^(?:exclude|reject|avoid|ineligible|none\b|unknown\b|not\b|n\/a\b)/i.test(text);
  let company = false, title = false, section = "";
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim().replace(/^(?:[-*•]+\s+|#{1,6}\s+)/u,"");
    const heading = line.replace(/\s*\([^)]*\)\s*:?$/,"").replace(/:$/,"").trim();
    if (companyHeading.test(heading)) {section="company";continue;}
    if (roleHeading.test(heading)) {section="title";continue;}
    if (/^(?:evidence|exclusions?|decision policy|notes?)\b/i.test(heading)) section="";
    const labeled = /^([^:]+):\s*(.+)$/.exec(line);
    if (labeled && companyHeading.test(labeled[1]) && positive(labeled[2])) {
      const details = labeled[2];
      if (/\b(?:companies|software|firms|organizations|businesses|retailers|manufacturers|consultancies|providers|employees)\b/i.test(details)) company=true;
    }
    const detail = companyDetail.test(line) && labeled && positive(labeled[2]);
    if (detail || positive(line) && section==="company" && companyStatement.test(line) && !/\bmust not\b/i.test(line)) company=true;
    const roleText = labeled && roleHeading.test(labeled[1]) ? labeled[2] : section==="title" ? line : "";
    if (roleText) {
      const candidate = roleText.split(/[.!?](?:\s|$)/,1)[0].trim();
      if (positive(candidate) && alternatives([candidate]).every(Boolean)) title=true;
    }
  }
  return {company,title};
}

// Certify only standalone, explicitly labeled declarations. Finding a quote
// inside a sentence cannot establish its full condition, polarity or scope.
export function coveredProfile(source:string, extracted:Criteria) {
  const labels = new Map<string,keyof Criteria>([
    ["segment","segment"],["firm size","headcount"],["employees","headcount"],["headquarters","geography"],
    ["location","geography"],["primary buyer","primary"],["primary","primary"],["secondary buyer","secondary"],
    ["excluded roles","roleExclusions"],["negative signal","negative"],["positive signal","positive"],
  ]);
  const declarations = new Map<keyof Criteria,string>();
  let allowedScopes:string[]|undefined, scopeSource:string|undefined, exactAuthority = false;
  const clean = (s:string) => s.trim().replace(/\s+/g," ").replace(/[.]$/,"").trim();
  for (const raw of source.trim().split(/\r?\n+|(?<=[.!?])\s+/)) {
    const clause = clean(raw);
    if (!clause || /^Seller: [\p{L}\p{N} &™'-]+$/iu.test(clause)) continue;
    if (/^Authority levels are exact, not minimum levels$/i.test(clause)) {
      exactAuthority = true;
      continue;
    }
    const scope = /^(?:only )?([a-z ,]+) scope modifiers? (?:are|is) allowed$/i.exec(clause);
    const unscoped = /^Scope modifiers: none$/i.test(clause);
    if (scope || unscoped) {
      if (allowedScopes) return null;
      allowedScopes = unscoped ? [] : scope![1].toLowerCase().split(/\s*,\s*(?:and\s+)?|\s+and\s+/);
      if (allowedScopes.some(value=>!["regional","national","global"].includes(value))) return null;
      scopeSource = clause;
      continue;
    }
    const declaration = /^([^:]+): (.+)$/.exec(clause);
    const field = declaration && labels.get(declaration[1].toLowerCase());
    if (!field || declarations.has(field)) return null;
    declarations.set(field,declaration[2]);
  }
  for (const [field,value] of declarations) {
    // A list split by the model is equivalent only for the supported OR lists.
    const normalize = (v:string)=>["primary","secondary","roleExclusions","geography"].includes(field)
      ? clean(v).replace(/\s+or\s+(?!higher\b)/ig,"; ").replace(/\s*[,;]\s*/g,"; ") : clean(v);
    if (normalize(value)!==extracted[field].map(normalize).join("; ")) return null;
  }
  if (keys.some(field=>extracted[field].length && !declarations.has(field))) return null;
  const roleRequirements = alternatives([...extracted.primary,...extracted.secondary,...extracted.roleExclusions]);
  if (roleRequirements.some(value=>!value || exactAuthority && value.minimum)) return null;
  if (extracted.headcount.length && parts(extracted.headcount).some(value=>!interval(value))) return null;
  return {scopeSource, exactAuthority, titlePolicy:allowedScopes===undefined ? undefined : {allowedScopes}};
}

function exactFacet(required: string[], actual: string | undefined, vocabulary: ReadonlyMap<string,string>): Decision {
  if (!required.length) return "PASS";
  const value = vocabulary.get(key(actual ?? ""));
  const accepted = parts(required).map(s => vocabulary.get(key(s)));
  if (!value || accepted.some(v => !v)) return "UNCERTAIN";
  return accepted.includes(value) ? "PASS" : "REJECT";
}
function titleDecision(c: Criteria, item: LeadRow, policy?:Rules["titlePolicy"], facts?:Role[]): Decision {
  const roles = alternatives([...c.primary,...c.secondary]);
  const exclusions = alternatives(c.roleExclusions);
  if (c.roleRequirements.length || [...roles,...exclusions].some(r=>!r)) return "UNCERTAIN";
  const explicit = item.Title ?? "";
  if (!explicit.trim() && policy?.rejectMissingEvidence) return "REJECT";
  const metadataLevel = levels.get(key(item.Seniority ?? ""));
  const metadataDepartment = departments.get(key(item.Department ?? ""));
  const head = /^head of (.+)$/.exec(key(explicit));
  const headDepartment = head && departments.get(head[1]);
  const candidates = facts ?? titleRoles(explicit) ??
    (policy?.headUsesSeniority && metadataLevel && headDepartment ? [{level:metadataLevel,department:headDepartment}] : null);
  if (!candidates || (!roles.length && !c.department.length && !c.seniority.length)) return "UNCERTAIN";

  function matches(required:Role|null, candidate:Role): Decision {
    if (!required) return "UNCERTAIN";
    const rank = hierarchy.indexOf(candidate.level);
    if (required.department && candidate.department && required.department !== candidate.department) return "REJECT";
    if (required.scope && candidate.scope && required.scope !== candidate.scope) return "REJECT";
    if (required.minimum && rank<0) return "UNCERTAIN";
    if (required.minimum ? rank < hierarchy.indexOf(required.level) : candidate.level !== required.level) return "REJECT";
    return (required.department && !candidate.department) || (required.scope && !candidate.scope) ? "UNCERTAIN" : "PASS";
  }
  function evaluate(candidates:Role[]):Decision {
    if (candidates.some(candidate=>exclusions.some(r=>matches(r,candidate)==="PASS"))) return "REJECT";
    const uncertainExclusion = candidates.some(candidate=>exclusions.some(r=>matches(r,candidate)==="UNCERTAIN"));
    const outcomes = candidates.map(candidate=>{
      if (candidate.scope && policy?.allowedScopes && !policy.allowedScopes.includes(candidate.scope)) return "REJECT";
      const department = exactFacet(c.department,candidate.department,departments);
      const level = exactFacet(c.seniority,candidate.level,levels);
      const matchingRoles = roles.map(r=>matches(r,candidate));
      if (department==="REJECT" || level==="REJECT" || (roles.length && matchingRoles.every(d=>d==="REJECT"))) return "REJECT";
      if (department==="PASS" && level==="PASS" && (!roles.length || matchingRoles.includes("PASS")) &&
        !uncertainExclusion) return "PASS";
      return "UNCERTAIN";
    });
    return outcomes.includes("PASS") ? "PASS" : outcomes.every(d=>d==="REJECT") ? "REJECT" : "UNCERTAIN";
  }
  const effective = candidates.map(role=>({...role,department:role.department ?? (candidates.length===1 ? metadataDepartment : undefined)}));
  const outcome = evaluate(effective);
  if (policy?.preferExplicitCompound && candidates.length>1) return outcome;
  const consistent = candidates.some(role=>
    (!item.Seniority || role.level===metadataLevel || (metadataLevel && role.level.endsWith(" "+metadataLevel))) &&
    (!item.Department || !role.department || role.department===metadataDepartment));
  if (consistent) return outcome;
  if (outcome==="REJECT" && metadataDepartment && metadataLevel &&
    evaluate([{department:metadataDepartment,level:metadataLevel}])==="REJECT") return "REJECT";
  return "UNCERTAIN";
}

// Unsupported rule semantics retain the reviewed rubric and its semantic path.
export function structuredTitle(rules:unknown,prompt:string): Rules|null {
  if (!verified(rules,"title",prompt)) return null;
  const c = rules.criteria;
  return !c.roleRequirements.length && !!(c.primary.length || c.secondary.length || c.department.length || c.seniority.length) &&
    [...alternatives([...c.primary,...c.secondary]),...alternatives(c.roleExclusions)].every(Boolean) &&
    parts(c.department).every(s=>departments.has(key(s))) &&
    parts(c.seniority).every(s=>levels.has(key(s))) ? rules : null;
}

// A fact proposal can separate complete role phrases in an unusual title format.
// All title text must be accounted for, and recognized functions and authority
// are still parsed locally. An invented role or omitted modifier cannot qualify.
export function extractedTitleDecision(rules:Rules,item:LeadRow,spans:string[]):Decision {
  if (!spans.length || spans.length>6) return "UNCERTAIN";
  let remaining = (item.Title ?? "").trim();
  for (const [index,span] of spans.entries()) {
    if (!span || !remaining.startsWith(span)) return "UNCERTAIN";
    remaining = remaining.slice(span.length).trimStart();
    if (index < spans.length-1) {
      const delimiter = /^[|·•]\s*/u.exec(remaining);
      if (!delimiter) return "UNCERTAIN";
      remaining = remaining.slice(delimiter[0].length);
    }
  }
  const facts = spans.map(role);
  if (remaining || !facts.every(fact=>fact!==null)) return "UNCERTAIN";
  return titleDecision(rules.criteria,item,rules.titlePolicy,facts);
}

export function needsTitleExtraction(item:LeadRow) {
  return !!item.Title?.trim() && titleRoles(item.Title)===null;
}

function companyDecision(c: Criteria, item: LeadRow): Decision {
  if (c.requirements.some(v => /\b(except|unless|instead|alternatively)\b/i.test(v))) return "UNCERTAIN";
  const count = employeeDecision(c.headcount,item), location = locationDecision(c.geography,item);
  if (count === "REJECT" || location === "REJECT") return "REJECT";
  if (count === "UNCERTAIN" || location === "UNCERTAIN") return "UNCERTAIN";
  if (c.segment.length || c.business.length || c.requirements.length || c.disqualifiers.length) return "UNCERTAIN";
  return c.headcount.length || c.geography.length ? "PASS" : "UNCERTAIN";
}

export function evaluateRules(rules: unknown, stage: Stage, prompt: string, item: LeadRow): Decision {
  if (!verified(rules,stage,prompt)) return "UNCERTAIN";
  return stage === "company" ? companyDecision(rules.criteria,item) : titleDecision(rules.criteria,item,rules.titlePolicy);
}

export function unresolvedPrompt(rules: unknown, stage: Stage, prompt: string, items: LeadRow[]): string {
  if (!items.length || stage !== "company" || !verified(rules,stage,prompt)) return prompt;
  const c = rules.criteria;
  if (c.requirements.length) return prompt;
  const remove = new Set<string>();
  if (c.headcount.length && items.every(i => employeeDecision(c.headcount,i) === "PASS"))
    remove.add("Required employee count: " + c.headcount.join("; ") + ". Use the numeric headcount when available; it takes precedence over a size band.");
  if (c.geography.length && items.every(i => locationDecision(c.geography,i) === "PASS"))
    remove.add("Required company location: " + c.geography.join("; "));
  return prompt.split("\n").filter(line => !remove.has(line)).join("\n");
}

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
  titlePolicy?: {preferExplicitCompound?:boolean; headUsesSeniority?:boolean; rejectMissingEvidence?:boolean; allowedScopes?:string[]; excludedModifiers?:string[]} };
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

export function locationDecision(required: string[], item: LeadRow): Decision {
  if (!required.length) return "PASS";
  function place(s: string) { const k = key(s); return aliases.get(k) ?? k; }
  const country = place(item["Company Country"] ?? "");
  const region = places.get(country);
  if (!region) return "UNCERTAIN";
  const allowed = required.flatMap(v => v.split(/\s+or\s+|[,;]/i)).map(place);
  if (allowed.includes(country) || allowed.includes(region)) return "PASS";
  return allowed.every(v => Object.hasOwn(regions,v) || places.has(v)) ? "REJECT" : "UNCERTAIN";
}

// A declared contact section belongs to the title stage. Keep subsequent
// sections (including custom evidence policy) in their original order.
function companySourceTail(tail:string) {
  const heading=/^(?:contact|buyer|title|role)[ \t]+(?:requirements|criteria)(?:[ \t]*\(([^()\r\n]*)\))?[ \t]*:?[ \t]*\r?\n/i.exec(tail);
  if (!heading || (heading[1] && !/^(?:all mandatory|any (?:one )?(?:eligible )?(?:roles?|titles?|contacts?|buyers?))$/i.test(heading[1]))) return tail;
  const body=tail.slice(heading[0].length);
  // PDF wrapping can put half a sentence on a line. A paragraph break or
  // a heading after a finished sentence bounds the declared section.
  const boundary=/\r?\n[ \t]*\r?\n|(?<=[.!?])\r?\n(?=[^.!?\r\n]+(?:\r?\n|$))/.exec(body);
  const contact=boundary ? body.slice(0,boundary.index) : body;
  // A mixed employer/contact condition is not a standalone title section.
  const clauses=contact.replace(/\s+/g," ").split(/(?<=[.!?])\s+/);
  const roleOnly=clauses.every(clause=>{
    const words=key(clause.replace(/[.!?]$/,"")).split(" ");
    if (alternatives([clause.replace(/[.!?]$/,"")]).every(Boolean)) return true;
    // Unknown terms may carry a custom employer condition. Preserve that
    // passage unless its entire vocabulary concerns roles and role policy.
    return words.every(word=>rolePolicyWords.has(word));
  });
  const rest=roleOnly
    ? (boundary ? body.slice(boundary.index).trimStart() : "")
    : tail;
  // The final lead join is already performed downstream. Remove only a
  // standalone conjunction of the two stages, never a qualified exception.
  return withoutLeadJoin(rest);
}

function withoutLeadJoin(text:string) {
  const join=/(?:^|(?<=[.!?\n])[ \t\r\n]*)(?:qualify|approve|accept)(?:\s+(?:a|the)\s+lead)?\s+only\s+(?:when|if)\s+(?:both\s+)?(?:company\s+and\s+contact|contact\s+and\s+company)\s+(?:requirements|criteria)\s+are\s+(?:established|met|satisfied)\.(?=\s|$)/gi;
  return text.replace(join,"").trim();
}

// A full-source rubric can still prove an independent rejection. Recognize only
// explicit mandatory sentences, and leave exceptions and free-form semantics
// with the approved rubric. This proof never approves a company by itself.
export function authoritativeCompanyChecks(rules:Rules|null,prompt:string) {
  const marker = "\n\nAuthoritative ICP source\n";
  if (!rules?.sourceOnly || rules.company!==prompt || !prompt.includes(marker)) return null;
  const source = prompt.slice(prompt.indexOf(marker)+marker.length);
  const section = /^(?:company|organization|account|employer)[ \t]+(?:requirements|criteria)[ \t]*\(all mandatory\)[ \t]*\r?\n/im.exec(source);
  if (!section) return null;
  // The multline anchor finds headings; collect complete sentences between
  // those headings rather than interpreting a clause split by PDF wrapping.
  const companyText = source.slice(section.index+section[0].length);
  const end = /^(?:contact|buyer|title|role)\s+(?:requirements|criteria)\b/im.exec(companyText);
  const company = (end ? companyText.slice(0,end.index) : companyText).trim();
  const remainder = source.slice(0,section.index)+"\n"+(end ? companyText.slice(end.index) : "");
  if (/\b(?:unless|except|exceptions?|overrides?|waiv\w*|either|and\/or|depending|alternatively|instead|irrespective)\b/i.test(company) ||
      /(?:except|unless|waive|override)[^.!?]*\b(?:company|headcount|headquarters|employee)|\b(?:company|headcount|headquarters|employee)[^.!?]*(?:except|unless|waive|override)/i.test(remainder)) return null;
  const originalSentences = company.split(/(?<=[.!?])\s+/);
  const sentences = originalSentences.map(sentence=>sentence.replace(/\s+/g," "));
  if (sentences.some(sentence=>/^or\b/i.test(sentence))) return null;
  const ranges = sentences.flatMap(sentence=>{
    const m=/^Employee count must be between (\d+) and (\d+) (inclusive|exclusive)\.$/i.exec(sentence);
    if(!m)return [];
    const delta=m[3].toLowerCase()==="exclusive"?1:0;
    const band = `${Number(m[1])+delta}-${Number(m[2])-delta}`;
    return interval(band) ? [{sentence,value:band}] : [];
  });
  const locations = sentences.flatMap(sentence=>{
    const m=/^Company headquarters must be in (.+)\.$/i.exec(sentence);
    const allowed=m?.[1].split(/\s+or\s+|[,;]/i).map(value=>key(value).replace(/^the /,""));
    if(!allowed?.every(place=>places.has(place)||aliases.has(place)||Object.hasOwn(regions,place)))return [];
    return [{sentence,value:allowed.join("; ")}];
  });
  const requiresSoftware = sentences.some(sentence=>
    /^(?:The company must )?sell (?:(?:subscription(?:-| )based|cloud(?:-| )based|enterprise|commercial|business|B2B) )*software(?: to (?:businesses|companies|enterprises|organizations))?(?: \([a-z0-9 -]+\))?\.$/i.test(sentence));
  const resolved = new Set([...(ranges.length===1?ranges:[]),...(locations.length===1?locations:[])].map(rule=>rule.sentence));
  const semanticText = originalSentences.filter((_,i)=>!resolved.has(sentences[i])).join(" ");
  const start = prompt.indexOf(marker)+marker.length+section.index+section[0].length;
  const originalTail=end ? companyText.slice(end.index) : "";
  const tail=companySourceTail(originalTail);
  const semanticPrompt = resolved.size || tail!==originalTail
    ? [prompt.slice(0,start)+semanticText,tail].filter(Boolean).join("\n") : prompt;
  return {headcount:ranges.length===1?[ranges[0].value]:[],geography:locations.length===1?[locations[0].value]:[],
    requiresSoftware,semanticPrompt};
}

export function authoritativeCompanyMismatch(checks:ReturnType<typeof authoritativeCompanyChecks>,item:LeadRow) {
  return !!checks && (employeeDecision(checks.headcount,item)==="REJECT" ||
    locationDecision(checks.geography,item)==="REJECT" ||
    (checks.requiresSoftware && /(?:^|[.;]\s*)\s*(?:it |the company )?does not sell software\s*(?:[.;]|$)/i.test(item["Company Description"] ?? "")));
}

export function companyEvidenceForReview(item:LeadRow) {
  return !!(item["Company Description"]?.trim() && item["Company Country"]?.trim() &&
    (item["Company Size"]?.trim() || item["Company Employee Count"]?.trim()));
}

export type CompanyChecks = {
  headcount: string[];
  geography: string[];
  businessEvidence: boolean;
  structuredOnly?: boolean;
};

export function semanticCompanyChecks(rules: Rules|null, prompt: string): CompanyChecks | undefined {
  const source = authoritativeCompanyChecks(rules,prompt);
  if (source) return {headcount:source.headcount,geography:source.geography,businessEvidence:source.requiresSoftware};
  if (!verified(rules,"company",prompt)) return;
  const c = rules.criteria;
  const headcount=!c.requirements.length && parts(c.headcount).every(interval) ? c.headcount : [];
  const geography=!c.requirements.length &&
      c.geography.flatMap(value=>value.split(/\s+or\s+|[,;]/i)).map(key)
        .every(place=>places.has(place)||aliases.has(place)||Object.hasOwn(regions,place)) ? c.geography : [];
  return {headcount,geography,
    structuredOnly:!!(headcount.length || geography.length) && headcount.length===c.headcount.length &&
      geography.length===c.geography.length && !c.segment.length && !c.business.length &&
      !c.requirements.length && !c.disqualifiers.length,
    businessEvidence:!!c.business.length,
  };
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
const rolePolicyWords = new Set([
  ...[...levels.keys(),...departments.keys()].flatMap(value=>value.split(" ")),
  ..."a an the and or of for to in are is be do does not only when if unless as with without at any one all".split(" "),
  ..."role roles title titles authority level levels exact minimum maximum seniority scope scopes modifier modifiers regional national global".split(" "),
  ..."include exclude qualify qualifies eligible ineligible allowed excluded required separate explicitly established associate assistant deputy".split(" "),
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

const companyHeading = /^(?:(?:ideal|target|eligible|prospective)\s+)?(?:compan(?:y|ies)|organi[sz]ations?|employers?|accounts?|businesses|firmographics?)(?:\s+(?:requirements?|criteria|eligibility|fit|profile|targets?))?$/i;
const roleHeading = /^(?:(?:primary|secondary|target|eligible|ideal)\s+)?(?:contacts?|buyers?|decision[ -]makers?|job titles?|roles?|buyer roles?|buyer personas?)(?:\s+(?:requirements?|criteria|eligibility|fit|profile|targets?|titles?|roles?))?$/i;

// An incomplete model summary can still be usable when the original document
// explicitly identifies its targets. These checks establish presence only;
// they do not extract restrictions or authorize deterministic scoring.
export function sourceTargets(source:string) {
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

// Compile only complete, supported statements. The editable source and historical
// prompt cache stay authoritative; projection happens after prompt approval.
export function projectTitle(rules:Rules|null, prompt:string): {prompt:string;rules:Rules|null;uncertain?:boolean} {
  const marker="\n\nAuthoritative ICP source\n";
  if (!rules?.sourceOnly || rules.title!==prompt && !prompt.includes(marker)) return {prompt,rules};
  const source=prompt.split(marker)[1];
  const unknown={prompt, rules:null, uncertain:true};
  if (rules.title!==prompt || !source || prompt.split(marker).length!==2) return unknown;
  const headings=Array.from(source.matchAll(/^([^\r\n():]+?)(?:[ \t]*\(([^()\r\n]*)\))?[ \t]*:?[ \t]*\r?$/gm));
  const companies=headings.filter(h=>companyHeading.test(h[1].trim()));
  const contacts=headings.filter(h=>roleHeading.test(h[1].trim()));
  const [company]=companies, [contact]=contacts;
  if (companies.length!==1 || contacts.length!==1 || company.index>=contact.index ||
      company[2] && !/^all mandatory$/i.test(company[2])) return unknown;
  const preamble=source.slice(0,company.index).trim();
  const employer=source.slice(company.index+company[0].length,contact.index).trim();
  // An unrecognized passage before the contact section may govern both stages.
  // Keep it authoritative and explicitly abstain instead of dropping it.
  const sentences=(s:string)=>s.trim().replace(/\s+/g," ").split(/(?<=[.!?])\s+/);
  if (preamble && !preamble.split(/\r?\n/).every(line=>
    /^(?:ideal customer profile|[\w. -]+ \| [\w -]+ campaign)$/i.test(line.trim()))) return unknown;
  function companyOnly(clause:string) {
    if (/^Employee count must be between \d+ and \d+ (?:inclusive|exclusive)\.$/i.test(clause)) return true;
    const location=/^Company headquarters must be in (.+)\.$/i.exec(clause);
    if (location) return location[1].split(/\s+or\s+|[,;]/i).every(value=>{
      const place=key(value).replace(/^the /,"");
      return places.has(place) || aliases.has(place) || Object.hasOwn(regions,place);
    });
    if (/^(?:the company must )?(?:sell|provide|offer) (?:[\w-]+ )?software to (?:businesses|companies|enterprises|employers|organizations)(?: \([\w-]+(?: [\w-]+)?\))?\.$/i.test(clause)) return true;
    if (/^(?:employees|firm size|headcount):\s*\d+(?:\s*[-?]\s*\d+)?\.?$/i.test(clause)) return true;
    const exclude=/^exclude (.+)\.$/i.exec(clause);
    return !!exclude && exclude[1].split(/,\s*(?:and )?| and /i).every(noun=>
      /^(?:(?:consumer-only|commercial|industrial|software|retail|wholesale|public|private) )*(?:firms|companies|businesses|retailers|resellers|consultancies|manufacturers|organizations)$/i.test(noun));
  }
  if (!sentences(employer).every(companyOnly)) return unknown;
  const body=source.slice(contact.index+contact[0].length);
  const evidence=/^(?:evidence(?: and decision)? policy|evidence requirements|decision policy):?[ \t]*\r?$/im.exec(body);
  const roles=sentences(withoutLeadJoin((evidence ? body.slice(0,evidence.index) : body).replace(/\s+/g," "))).filter(clause=>!companyOnly(clause));
  const policy=evidence ? sentences(withoutLeadJoin(body.slice(evidence.index+evidence[0].length).replace(/\s+/g," ").trim())).filter(clause=>!companyOnly(clause)).join(" ") : "";
  const rubric=["Evaluate contact eligibility. Match function and authority within the same role.",contact[0].trim(),
    ...roles,policy].filter(Boolean).join("\n");
  // A cross-stage exception needs evidence beyond the title contract.
  if (/\b(?:compan(?:y|ies)|employer|headquarters|headcount|employees?|revenue|firmographics?)\b/i.test([...roles,policy].join(" "))) return unknown;
  const semantic={prompt:rubric+"\nUse only supplied contact evidence. Return uncertain if an applicable requirement cannot be established.",rules:null};
  if (!roles.length || contact[2] && !/^any (?:one )?eligible roles?$/i.test(contact[2]) || !alternatives([roles[0].replace(/\.$/,"")]).every(Boolean)) return semantic;
  const c=Object.fromEntries(keys.map(k=>[k,[] as string[]])) as Criteria;
  c.primary=[roles[0].replace(/\.$/,"")];
  const declarations=["Primary: "+c.primary[0]];
  let excludedModifiers:string[]|undefined;
  const list=(s:string)=>s.toLowerCase().split(/,\s*(?:and )?| and /);
  const targets=alternatives(c.primary);
  for (const clause of roles.slice(1)) {
    const excluded=/^Exclude ([a-z ,]+) roles\.$/i.exec(clause);
    const exception=/^(.+) roles do not qualify unless a separate explicitly eligible role is established\.$/i.exec(clause);
    if (excluded && list(excluded[1]).every(v=>["associate","assistant","deputy"].includes(v))) {
      excludedModifiers=[...(excludedModifiers??[]),...list(excluded[1])];
    } else if (exception && list(exception[1]).every(v=>{
      // This exception is redundant only for roles disjoint from every target.
      const other=role(v);
      return targets.every(r=>r?.department && (other?.department
        ? r.department!==other.department || !r.minimum && r.level!==other.level
        : departments.has(v) && r.department!==departments.get(v)));
    })) continue;
    else if (/^Authority levels are exact|^(?:[a-z ,]+ )?scope modifiers?\b/i.test(clause)) declarations.push(clause);
    else return semantic;
  }
  if (policy && !sentences(policy).every(s=>/^(?:Use only the supplied lead data|Reject confirmed mismatches|If a required fact is missing and no confirmed mismatch exists, record insufficient evidence; do not invent facts|Continue processing the remaining leads)\.$/i.test(s))) return semantic;
  const coverage=coveredProfile(declarations.join("\n"),c);
  if (!coverage) return semantic;
  return {prompt:rubric,rules:{version:1 as const,company:rules.company,title:rubric,criteria:c,
    titlePolicy:{...coverage.titlePolicy,excludedModifiers}}};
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
  const parsed = facts ?? titleRoles(explicit) ??
    (policy?.headUsesSeniority && metadataLevel && headDepartment ? [{level:metadataLevel,department:headDepartment}] : null);
  if (!parsed || (!roles.length && !c.department.length && !c.seniority.length)) return "UNCERTAIN";
  const candidates = policy?.excludedModifiers ? parsed.filter(candidate=>
    !policy.excludedModifiers!.some(modifier=>candidate.level.startsWith(modifier+" "))) : parsed;
  if (!candidates.length) return "REJECT";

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
  const effective = candidates.map(role=>({...role,department:role.department ?? (parsed.length===1 ? metadataDepartment : undefined)}));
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

export function firmographicDecision(checks:Pick<CompanyChecks,"headcount"|"geography">|undefined, item:LeadRow):Decision {
  if (!checks) return "PASS";
  const count=employeeDecision(checks.headcount,item), location=locationDecision(checks.geography,item);
  if (count==="REJECT" || location==="REJECT") return "REJECT";
  return count==="PASS" && location==="PASS" ? "PASS" : "UNCERTAIN";
}

function companyDecision(c: Criteria, item: LeadRow): Decision {
  if (c.requirements.some(v => /\b(except|unless|instead|alternatively|either|or|waiv\w*|overrides?)\b/i.test(v))) return "UNCERTAIN";
  const structured=firmographicDecision(c,item);
  if (structured!=="PASS") return structured;
  if (c.segment.length || c.business.length || c.requirements.length || c.disqualifiers.length) return "UNCERTAIN";
  return c.headcount.length || c.geography.length ? "PASS" : "UNCERTAIN";
}

export function evaluateRules(rules: unknown, stage: Stage, prompt: string, item: LeadRow): Decision {
  if (!verified(rules,stage,prompt)) return "UNCERTAIN";
  return stage === "company" ? companyDecision(rules.criteria,item) : titleDecision(rules.criteria,item,rules.titlePolicy);
}

export function unresolvedPrompt(rules: unknown, stage: Stage, prompt: string, items: LeadRow[]): string {
  if (!items.length || stage !== "company") return prompt;
  const approved=rules as Rules|null;
  const source = authoritativeCompanyChecks(approved,prompt);
  if (source) return source.semanticPrompt;
  if (approved?.sourceOnly && approved.company===prompt && prompt.includes("\n\nAuthoritative ICP source\n")) {
    const contact=/^(?:contact|buyer|title|role)[ \t]+(?:requirements|criteria)\b/im.exec(prompt);
    if (contact) return prompt.slice(0,contact.index)+companySourceTail(prompt.slice(contact.index));
  }
  if (!verified(rules,stage,prompt)) return prompt;
  const c = rules.criteria;
  const checks=semanticCompanyChecks(rules,prompt)!;
  const remove = new Set<string>();
  if (checks.headcount.length)
    remove.add("Required employee count: " + c.headcount.join("; ") + ". Use the numeric headcount when available; it takes precedence over a size band.");
  if (checks.geography.length)
    remove.add("Required company location: " + c.geography.join("; "));
  return prompt.split("\n").filter(line => !remove.has(line)).join("\n");
}

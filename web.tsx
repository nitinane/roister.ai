import React, { useEffect, useId, useState } from "react";
import type { FormEvent } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

type Campaign = {
  id: string;
  name: string;
  status: string;
  created_at: string;
  total: number;
};
type Detail = Campaign & {
  company_prompt: string;
  title_prompt: string;
  csv_name: string;
  pdf_name: string;
  error?: string;
  retry_at?: string;
  token_budget: number|null;
  usage: {
    requests: {stage:string; model:string; requests:number; retries:number; input:string|null; output:string|null;
      reported:string|null; reasoning:string|null; estimated:string; accounted:string; outstanding:number; mean_ms:string|null}[];
    work: {stage:string; cache_hits:string; local_decisions:string; deduplicated_inputs:string; ai_evaluations:string}[];
  };
  resume_stage?: string;
  counts: Record<string, number>;
};
type Lead = {
  parse_message?: string;
  line: number;
  email: string;
  first_name: string;
  company: string;
  title: string;
  company_fit: string | null;
  title_fit: string | null;
  company_state: string;
  title_state: string;
  status: string;
};
const statusNames: Record<string, string> = {
  preparing: "Preparing",
  review: "Review prompts",
  company: "Company fit",
  title: "Title fit",
  finalizing: "Final checks",
  paused: "Paused",
  complete: "Completed",
  failed: "Needs attention",
  qualified: "Qualified",
  blank: "Blank email",
  malformed: "Malformed email",
  duplicate: "Duplicate",
  personal: "Personal email",
  mismatch: "Domain mismatch",
  parse_error: "Import error",
  company_no_fit: "Company no fit",
  title_no_fit: "Title no fit",
  company_uncertain: "Company evidence insufficient",
  title_uncertain: "Title evidence insufficient",
  fit: "Pass",
  no_fit: "Fail",
  insufficient_evidence: "Insufficient evidence",
  not_evaluated: "Not evaluated",
  pending: "Pending",
  processing_error: "Processing error",
};
const format = (value: number) => Number(value || 0).toLocaleString();
const date = (value: string) =>
  new Date(value).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
const isProcessing = (s: string) =>
  ["preparing", "company", "title", "finalizing"].includes(s);
const base = "/api/campaigns";
const detailPath = (id: string) => base + "/" + encodeURIComponent(id);

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options);
  if (!response.ok) {
    const body = await response.text();
    let reason = "";
    try {
      reason = JSON.parse(body).error;
    } catch {
      /* HTTP errors may have an empty body. */
    }
    throw new Error(
      reason || "Request failed (" + response.status + "). Please try again.",
    );
  }
  return response.status === 204 ? (undefined as T) : response.json();
}

function useResource<T>(url: string, polling: (data: T) => boolean) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const result = await request<T>(url);
        if (!live) return;
        setData(result);
        setError("");
        if (polling(result)) timer = setTimeout(load, 1800);
      } catch (e) {
        if (live) setError((e as Error).message);
      }
    }
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [url, version, polling]);
  return { data, error, reload: () => setVersion((v) => v + 1) };
}
const pollList = (items: Campaign[]) =>
  items.some((c) => isProcessing(c.status));
const pollCampaign = (c: Detail) => isProcessing(c.status);
const neverPoll = () => false;

const tabs = ["Overview", "Prompts", "Files", "Leads"] as const;
type Tab = (typeof tabs)[number];
const campaignLink = (id: string, tab?: Tab) =>
  "#campaign/" + encodeURIComponent(id) + (tab ? "/" + tab.toLowerCase() : "");

const paths = {
  layers: "M3 8l9-5 9 5-9 5-9-5zm0 4 9 5 9-5M3 16l9 5 9-5",
  settings:
    "M9 3h6l.6 2.5 2 .9 2.3-.8 2 3.4-1.9 1.7v2.6l1.9 1.7-2 3.4-2.3-.8-2 .9L15 21H9l-.6-2.5-2-.9-2.3.8-2-3.4L4 13.3v-2.6L2.1 9l2-3.4 2.3.8 2-.9L9 3zm6 9a3 3 0 1 0-6 0 3 3 0 1 0 6 0",
  upload: "M12 15V3m-5 5 5-5 5 5M3 14v5a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5",
  download: "M12 3v13m-5-5 5 5 5-5M3 17v4h18v-4",
  copy: "M8 7h11v14H8zM5 17H3V3h12v2",
  back: "M20 12H4m7-7-7 7 7 7",
  check: "M4 12l5 5L20 6",
};
function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
function Badge({ status }: { status?: string | null }) {
  if (!status) return <span className="muted">—</span>;
  const active = isProcessing(status);
  return (
    <span className={"badge " + (active ? "processing" : status)}>
      {active
        ? "Processing"
        : statusNames[status] || status.replaceAll("_", " ")}
    </span>
  );
}
function Problem({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div className="problem" role="alert">
      {message} {retry && <button onClick={retry}>Try again</button>}
    </div>
  );
}
function Dashboard() {
  const { data, error, reload } = useResource<Campaign[]>(base, pollList);
  const [menu, setMenu] = useState("");
  return (
    <>
      <header>
        <h1>Campaigns</h1>
        <a className="primary" href="#new">
          ＋ Create Campaign
        </a>
      </header>
      {error && <Problem message={error} retry={reload} />}
      {!data && !error && <p role="status">Loading campaigns…</p>}
      {data && (
        <div className="table-frame">
          <table>
            <thead>
              <tr>
                <th>Campaign Name</th>
                <th>Leads</th>
                <th>Status</th>
                <th>Created</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {data.map((c) => (
                <tr key={c.id}>
                  <td>
                    <a className="campaign-name" href={campaignLink(c.id)}>
                      {c.name}
                    </a>
                  </td>
                  <td>{format(c.total)}</td>
                  <td>
                    <Badge status={c.status} />
                  </td>
                  <td>{date(c.created_at)}</td>
                  <td>
                    <button
                      className="icon"
                      aria-label={"Actions for " + c.name}
                      aria-expanded={menu === c.id}
                      onClick={() => setMenu(menu === c.id ? "" : c.id)}
                    >
                      •••
                    </button>
                    {menu === c.id && (
                      <div className="row-actions">
                        {tabs.map((t) => (
                          <a key={t} href={campaignLink(c.id, t)}>
                            {t}
                          </a>
                        ))}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
              {!data.length && (
                <tr>
                  <td colSpan={5} className="empty">
                    No campaigns yet. <a href="#new">Create a campaign</a> to
                    upload your first list.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
function Upload({
  label,
  name,
  accept,
  hint,
}: {
  label: string;
  name: string;
  accept: string;
  hint: string;
}) {
  const id = useId();
  const [file, setFile] = useState("");
  return (
    <div>
      <label htmlFor={id}>{label}</label>
      <div className="dropzone">
        <Icon name="upload" />
        <span>
          {file || (
            <>
              Drag and drop your {name === "csv" ? "CSV" : "ICP"} here, or{" "}
              <u>choose file</u>
            </>
          )}
        </span>
        <small>{hint}</small>
        <input
          id={id}
          type="file"
          accept={accept}
          name={name}
          required
          onChange={(e) => setFile(e.target.files?.[0]?.name || "")}
        />
      </div>
    </div>
  );
}
function BudgetField({value}:{value?:number|null}) {
  const id = useId();
  return <div><label htmlFor={id}>Campaign token budget</label>
    <input id={id} name="token_budget" type="number" min="0" max="2147483647" step="1"
      defaultValue={value ?? ""} placeholder="Unlimited" aria-describedby={id+"-hint"}/>
    <small id={id+"-hint"}>Processing pauses when the next model request would exceed this allowance.</small></div>;
}
function Create() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const body = new FormData(e.currentTarget);
    setBusy(true);
    setError("");
    try {
      const csv=body.get("csv") as File, pdf=body.get("pdf") as File;
      if(csv.size>160*1024**2 || pdf.size>8*1024**2) throw new Error("Use a CSV up to 160 MB and a PDF up to 8 MB.");
      let options: RequestInit = {method:"POST",body};
      if(csv.size+pdf.size>3*1024**2){
        const uploadId=crypto.randomUUID(), chunkSize=2*1024**2;
        for(const [kind,file] of [["csv",csv],["pdf",pdf]] as const){
          for(let offset=0;offset<file.size;offset+=chunkSize){
            await request(base+"/uploads/"+uploadId+"/"+kind+"/"+offset/chunkSize,{
              method:"PUT",headers:{"Content-Type":"application/octet-stream"},
              body:file.slice(offset,offset+chunkSize),
            });
          }
        }
        options={method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({
          uploadId,name:body.get("name"),token_budget:body.get("token_budget"),csv:{name:csv.name,size:csv.size},pdf:{name:pdf.name,size:pdf.size},
        })};
      }
      const c = await request<{ id: string }>(base, options);
      location.hash = campaignLink(c.id);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <>
      <header>
        <h1>Create Campaign</h1>
      </header>
      <form onSubmit={submit}>
        <fieldset disabled={busy}>
          <div>
            <label htmlFor="name">Campaign Name</label>
            <input
              id="name"
              name="name"
              placeholder="e.g. Honeybadger – Tech Companies"
              required
              maxLength={120}
              pattern=".*\S.*"
            />
          </div>
          <Upload
            label="Upload Leads CSV"
            name="csv"
            accept=".csv"
            hint="CSV (up to 100,000 rows · 160 MB)"
          />
          <Upload
            label="Upload ICP (PDF)"
            name="pdf"
            accept=".pdf"
            hint="PDF (ICP / Targeting Definition · 8 MB)"
          />
          <BudgetField />
          {error && <Problem message={error} />}
          <div className="actions">
            <a className="button" href="#campaigns">
              Cancel
            </a>
            <button className="primary">
              {busy ? "Uploading…" : "Create Campaign"}
            </button>
          </div>
        </fieldset>
      </form>
    </>
  );
}
function Metric({
  label,
  value,
  highlight = false,
}: {
  label: string;
  value: number;
  highlight?: boolean;
}) {
  return (
    <div className={"metric" + (highlight ? " highlight" : "")}>
      <small>{label}</small>
      <strong>{format(value)}</strong>
    </div>
  );
}
function Progress({ c }: { c: Detail }) {
  const n = c.counts;
  // Import and cleaning commit before the campaign becomes visible.
  const stage = c.status === "title" ? 3 : c.status === "finalizing" ? 4 : 2;
  const company = n.company_fit + n.company_no_fit + (n.company_uncertain || 0),
    title = n.title_fit + n.title_no_fit + (n.title_uncertain || 0);
  const fraction =
    c.status === "company"
      ? company / Math.max(1, n.clean)
      : c.status === "title"
        ? title / Math.max(1, n.company_fit)
        : c.status === "finalizing"
          ? (n.qualified + n.personal + n.mismatch) / Math.max(1, n.title_fit)
          : 0;
  const percent = Math.floor((stage + fraction) * 20);
  return (
    <>
      <ol className="steps">
        {["Import", "Clean", "Company Fit", "Title Fit", "Finalize"].map(
          (s, i) => (
            <li
              key={s}
              aria-current={stage === i ? "step" : undefined}
              className={i < stage ? "done" : i === stage ? "current" : ""}
            >
              <i>{i < stage && <Icon name="check" />}</i>
              {s}
            </li>
          ),
        )}
      </ol>
      <section className="card meter">
        <div>
          <b>
            {c.status === "preparing"
              ? "Preparing prompts…"
              : "Processing leads…"}
          </b>
          <b>{percent}%</b>
        </div>
        <progress
          aria-label="Qualification progress"
          value={percent}
          max={100}
        />
      </section>
      <div className="progress-metrics">
        <Metric label="Leads Imported" value={n.total} />
        <Metric label="After Cleaning" value={n.clean} />
        <Metric label="Companies Scored" value={n.companies_scored} />
        <Metric label="Titles Scored" value={n.titles_scored} />
      </div>
    </>
  );
}
function TokenUsage({c}:{c:Detail}) {
  const {requests,work} = c.usage;
  const value = (n:string|null) => n === null ? "—" : format(Number(n));
  const accounted = requests.reduce((sum,r)=>sum+Number(r.accounted),0);
  return <section className="card">
    <h2>Model usage</h2>
    <p>{format(accounted)} tokens accounted for{c.token_budget !== null && ` of ${format(c.token_budget)} budgeted`}.</p>
    {requests.length ? <div className="table-frame"><table><thead><tr>
      {["Stage / model","Requests","Retries","Reported input","Reported output","Reasoning¹","Reported total","Estimated or reserved","Mean latency"].map(h=><th key={h}>{h}</th>)}
    </tr></thead><tbody>{requests.map(r=><tr key={r.stage+r.model}><td>{statusNames[r.stage] ?? r.stage}<br/><small>{r.model}</small></td>
      <td>{r.requests}</td><td>{r.retries}</td><td>{value(r.input)}</td><td>{value(r.output)}</td><td>{value(r.reasoning)}</td>
      <td>{value(r.reported)}</td><td>{value(r.estimated)}</td><td>{r.mean_ms===null?"—":value(r.mean_ms)+" ms"}</td></tr>)}</tbody></table>
      <small>¹ Reasoning tokens are included in output. Estimates cover outstanding requests and requests with incomplete provider usage.</small>
    </div> : <p>No requests recorded for this campaign.</p>}
    {work.length>0 && <div className="table-frame"><table><thead><tr>
      {["Stage","Cache hits","Local decisions","Duplicate inputs","AI decisions"].map(h=><th key={h}>{h}</th>)}
    </tr></thead><tbody>{work.map(r=><tr key={r.stage}><td>{statusNames[r.stage] ?? r.stage}</td>
      <td>{value(r.cache_hits)}</td><td>{value(r.local_decisions)}</td><td>{value(r.deduplicated_inputs)}</td><td>{value(r.ai_evaluations)}</td>
    </tr>)}</tbody></table></div>}
  </section>;
}
function Overview({ c }: { c: Detail }) {
  const n = c.counts;
  return (
    <>
      <div className="metrics four">
        <Metric label="Total Imported" value={n.total} />
        <Metric label="After Cleaning" value={n.clean} />
        <Metric label="Company Fit" value={n.company_fit} />
        <Metric label="Title Fit" value={n.title_fit} />
      </div>
      <div className="metrics three">
        <Metric label="Dropped – Personal Email" value={n.personal} />
        <Metric label="Dropped – Domain Mismatch" value={n.mismatch} />
        <Metric label="Final Qualified Leads" value={n.qualified} highlight />
      </div>
      <section className="card">
        <h2>Processing Breakdown</h2>
        <dl>
          {[
            ["Blank emails (dropped)", n.blank],
            ["Malformed emails (dropped)", n.malformed],
            ["Duplicate emails (dropped)", n.duplicate],
            ["Company no fit", n.company_no_fit],
            ["Title no fit", n.title_no_fit],
            ...(n.company_uncertain ? [["Insufficient company evidence", n.company_uncertain]] : []),
            ...(n.title_uncertain ? [["Insufficient title evidence", n.title_uncertain]] : []),
            ...(n.parse_error ? [["Import errors", n.parse_error]] : []),
          ].map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{format(Number(value))}</dd>
            </div>
          ))}
        </dl>
      </section>
    </>
  );
}
function Prompts({ c, reload }: { c: Detail; reload: () => void }) {
  const [company, setCompany] = useState(c.company_prompt),
    [title, setTitle] = useState(c.title_prompt);
  const [copied, setCopied] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const editable = c.status === "review";
  async function start(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const tokenBudget = new FormData(e.currentTarget).get("token_budget");
    setBusy(true);
    setError("");
    try {
      await request(detailPath(c.id) + "/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ company_prompt: company, title_prompt: title, token_budget:tokenBudget }),
      });
      location.hash = campaignLink(c.id);
      reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function copy(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      setError("");
    } catch {
      setError("Copy failed. Select the prompt text to copy it manually.");
    }
  }
  return (
    <form onSubmit={start}>
      <fieldset disabled={busy}>
        {[
          { label: "Company-Fit Prompt", value: company, set: setCompany },
          { label: "Title-Fit Prompt", value: title, set: setTitle },
        ].map(({ label, value, set }) => (
          <section className="card" key={label}>
            <div className="card-title">
              <h2>{label}</h2>
              <button
                type="button"
                className="icon"
                aria-label={"Copy " + label}
                title={"Copy " + label}
                onClick={() => copy(label, value)}
              >
                <Icon name={copied === label ? "check" : "copy"} />
              </button>
            </div>
            {editable ? (
              <textarea
                aria-label={label}
                value={value}
                onChange={(e) => set(e.target.value)}
                required
                rows={5}
                maxLength={30000}
              />
            ) : (
              <p className="prompt">{value || "Prompt generation pending."}</p>
            )}
          </section>
        ))}
        {error && <Problem message={error} />}
        {(editable || ["paused", "failed"].includes(c.status)) && (
          <BudgetField value={c.token_budget} />
        )}
        {(editable || ["paused", "failed"].includes(c.status)) && (
          <div className="actions">
            <button
              className="primary"
              disabled={editable && (!title.trim() || !company.trim())}
            >
              {busy
                ? "Starting…"
                : editable
                  ? "Save & start qualification"
                  : c.status === "paused"
                    ? "Resume processing"
                    : "Retry processing"}
            </button>
          </div>
        )}
      </fieldset>
    </form>
  );
}
type LeadResult = { rows: Lead[]; total: number };
function LeadPage({
  url,
  page,
  setPage,
}: {
  url: string;
  page: number;
  setPage: (p: number) => void;
}) {
  const { data, error, reload } = useResource<LeadResult>(url, neverPoll);
  const [selected, setSelected] = useState<number[]>([]);
  if (error) return <Problem message={error} retry={reload} />;
  if (!data) return <p>Loading leads…</p>;
  const pages = Math.max(1, Math.ceil(data.total / 50));
  const numbers = Array.from(
    new Set(
      [1, 2, 3, page - 1, page, page + 1, pages].filter(
        (x) => x >= 1 && x <= pages,
      ),
    ),
  ).sort((a, b) => a - b);
  return (
    <>
      <div className="table-frame">
        <table className="results">
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  aria-label="Inspect all rows on this page"
                  disabled={!data.rows.length}
                  checked={
                    !!data.rows.length && selected.length === data.rows.length
                  }
                  onChange={(e) =>
                    setSelected(
                      e.target.checked ? data.rows.map((r) => r.line) : [],
                    )
                  }
                />
              </th>
              {[
                "Email",
                "First Name",
                "Company",
                "Company Fit",
                "Title Fit",
              ].map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.rows.map((r) => (
              <React.Fragment key={r.line}>
                <tr>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={"Inspect row " + r.line}
                      checked={selected.includes(r.line)}
                      onChange={(e) =>
                        setSelected(
                          e.target.checked
                            ? [...selected, r.line]
                            : selected.filter((i) => i !== r.line),
                        )
                      }
                    />
                  </td>
                  <td>{r.email || "—"}</td>
                  <td>{r.first_name || "—"}</td>
                  <td>{r.company || "—"}</td>
                  <td>
                    <Badge status={r.company_state} />
                  </td>
                  <td>
                    <Badge status={r.title_state} />
                  </td>
                </tr>
                {selected.includes(r.line) && (
                  <tr className="row-detail">
                    <td colSpan={6}>
                      Row {r.line} · {r.title || "No title"} ·{" "}
                      <Badge status={r.status} /> {r.parse_message}
                    </td>
                  </tr>
                )}
              </React.Fragment>
            ))}
            {!data.rows.length && (
              <tr>
                <td colSpan={6} className="empty">
                  No leads match these filters.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="pager">
        <div>
          <button
            aria-label="Previous page"
            disabled={page === 1}
            onClick={() => setPage(page - 1)}
          >
            ‹
          </button>
          {numbers.map((n, i) => (
            <React.Fragment key={n}>
              {i > 0 && n > numbers[i - 1] + 1 && <span>…</span>}
              <button
                aria-label={"Page " + n}
                aria-current={page === n ? "page" : undefined}
                onClick={() => setPage(n)}
              >
                {n}
              </button>
            </React.Fragment>
          ))}
          <button
            aria-label="Next page"
            disabled={page === pages}
            onClick={() => setPage(page + 1)}
          >
            ›
          </button>
        </div>
        <span>
          {data.total ? (page - 1) * 50 + 1 : 0}–
          {format(Math.min(page * 50, data.total))} of {format(data.total)}
        </span>
      </div>
    </>
  );
}
function defaultStatus() {
  return localStorage.getItem("roister.leads.view") === "qualified"
    ? "qualified"
    : "";
}
function Leads({ c }: { c: Detail }) {
  const [filters, setFilters] = useState(() => ({
    company_fit: "",
    title_fit: "",
    status: defaultStatus(),
  }));
  const [page, setPage] = useState(1);
  const url =
    detailPath(c.id) +
    "/leads?" +
    new URLSearchParams({ ...filters, page: String(page) });
  return (
    <>
      <div className="filters">
        {(["company_fit", "title_fit", "status"] as const).map((key, i) => {
          const name = ["Company Fit", "Title Fit", "Status"][i];
          const options =
            key === "status"
              ? [
                  "qualified",
                  "blank",
                  "malformed",
                  "duplicate",
                  "parse_error",
                  "company_no_fit",
                  "title_no_fit",
                  "company_uncertain",
                  "title_uncertain",
                  "personal",
                  "mismatch",
                ]
              : ["fit", "no_fit", "unscored"];
          return (
            <select
              key={key}
              aria-label={name}
              value={filters[key]}
              onChange={(e) => {
                setFilters({ ...filters, [key]: e.target.value });
                setPage(1);
              }}
            >
              <option value="">{name}: All</option>
              {options.map((v) => (
                <option key={v} value={v}>
                  {name}: {statusNames[v] || "Unscored"}
                </option>
              ))}
            </select>
          );
        })}
        {c.status === "complete" && (
          <a
            className="button export"
            href={detailPath(c.id) + "/export"}
            download
            aria-label="Export qualified leads as CSV"
          >
            <Icon name="download" /> Export CSV
          </a>
        )}
      </div>
      <LeadPage key={url} url={url} page={page} setPage={setPage} />
    </>
  );
}
function CampaignPage({ id, section }: { id: string; section: string }) {
  const {
    data: c,
    error,
    reload,
  } = useResource<Detail>(detailPath(id), pollCampaign);
  const [actionError, setActionError] = useState(""),
    [busy, setBusy] = useState(false);
  if (!c)
    return error ? (
      <Problem message={error} retry={reload} />
    ) : (
      <p>Loading campaign…</p>
    );
  const processing = isProcessing(c.status);
  const tab =
    tabs.find((t) => t.toLowerCase() === section) ||
    (["review", "failed"].includes(c.status) ? "Prompts" : "Overview");
  async function changeProcessing(action: "pause" | "retry-company") {
    setBusy(true);
    setActionError("");
    try {
      await request(detailPath(id) + "/" + action, { method: "POST" });
      reload();
    } catch (e) {
      setActionError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <header className="campaign-header">
        {!processing && (
          <a href="#campaigns" className="icon" aria-label="Back to campaigns">
            <Icon name="back" />
          </a>
        )}
        <h1>{c.name}</h1>
        <Badge status={c.status} />
      </header>
      {(actionError || error || c.error) && (
        <Problem
          message={actionError || error || c.error || ""}
          retry={actionError || error ? reload : undefined}
        />
      )}
      {processing ? (
        <>
          {c.retry_at && <p role="status">Provider rate limit reached. Processing will retry automatically at {new Date(c.retry_at).toLocaleTimeString()}. Your progress is saved.</p>}
          <Progress c={c} />
          <TokenUsage c={c} />
          <div className="actions">
            <button onClick={() => changeProcessing("pause")} disabled={busy}>
              {busy ? "Pausing…" : "Pause processing"}
            </button>
          </div>
        </>
      ) : (
        <>
          <nav className="tabs" aria-label="Campaign sections">
            {tabs.map((t) => (
              <a
                key={t}
                aria-current={tab === t ? "page" : undefined}
                href={campaignLink(id, t)}
              >
                {t}
              </a>
            ))}
          </nav>
          {tab === "Overview" && (
            <>
              <Overview c={c} />
              <TokenUsage c={c} />
              {c.status === "complete" && c.counts.company_uncertain > 0 && (
                <div className="actions">
                  <button onClick={() => changeProcessing("retry-company")} disabled={busy}>
                    {busy ? "Starting…" : "Retry insufficient company evidence"}
                  </button>
                </div>
              )}
              {["review", "paused", "failed"].includes(c.status) && (
                <div className="actions">
                  <a className="primary" href={campaignLink(id, "Prompts")}>
                    {c.status === "review"
                      ? "Review prompts"
                      : c.status === "paused"
                        ? "Resume campaign"
                        : "Review failed run"}
                  </a>
                </div>
              )}
            </>
          )}
          {tab === "Prompts" && (
            <Prompts key={c.status} c={c} reload={reload} />
          )}
          {tab === "Leads" && <Leads c={c} />}
          {tab === "Files" && (
            <section className="card">
              <h2>Source Files</h2>
              <dl>
                <div>
                  <dt>Leads CSV</dt>
                  <dd>{c.csv_name}</dd>
                </div>
                <div>
                  <dt>ICP (PDF)</dt>
                  <dd>{c.pdf_name}</dd>
                </div>
              </dl>
            </section>
          )}
        </>
      )}
    </>
  );
}
function Settings() {
  const [status, setStatus] = useState(defaultStatus);
  return (
    <>
      <header>
        <h1>Settings</h1>
      </header>
      <section className="card">
        <label htmlFor="default-view">Default leads view</label>
        <select
          id="default-view"
          value={status}
          onChange={(e) => {
            localStorage.setItem("roister.leads.view", e.target.value);
            setStatus(e.target.value);
          }}
        >
          <option value="">All leads</option>
          <option value="qualified">Qualified leads</option>
        </select>
        <p className="muted">
          Applies when you open a campaign’s Leads tab in this browser.
        </p>
      </section>
    </>
  );
}
function App() {
  const [hash, setHash] = useState(location.hash.slice(1));
  useEffect(() => {
    const change = () => {
      setHash(location.hash.slice(1));
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  const [route, id, section = ""] = hash.split("/");
  const settings = route === "settings";
  useEffect(() => {
    document.title =
      (settings
        ? "Settings"
        : route === "new"
          ? "Create Campaign"
          : route === "campaign"
            ? "Campaign Detail"
            : "Campaigns") + " · roister";
  }, [route, settings]);
  return (
    <div className="layout">
      <a
        className="skip"
        href="#main"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById("main")?.focus();
        }}
      >
        Skip to content
      </a>
      <aside>
        <a className="brand" href="#campaigns">
          roister
        </a>
        <nav aria-label="Workspace">
          <a href="#campaigns" aria-current={!settings ? "page" : undefined}>
            <Icon name="layers" />
            Campaigns
          </a>
          <a href="#settings" aria-current={settings ? "page" : undefined}>
            <Icon name="settings" />
            Settings
          </a>
        </nav>
      </aside>
      <main id="main" tabIndex={-1}>
        {settings ? (
          <Settings />
        ) : route === "new" ? (
          <Create />
        ) : route === "campaign" && id ? (
          <CampaignPage key={id} id={id} section={section} />
        ) : (
          <Dashboard />
        )}
      </main>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);

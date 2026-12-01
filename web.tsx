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
  fit: "Fit",
  no_fit: "No fit",
};
const stageNames = [
  "Import & clean",
  "Review prompts",
  "Company fit",
  "Title fit",
  "Final checks",
];
const stageIndex = [
  "preparing",
  "review",
  "company",
  "title",
  "finalizing",
  "complete",
];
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

function Badge({ status }: { status?: string | null }) {
  if (!status) return <span className="muted">—</span>;
  return (
    <span className={"badge " + status}>
      {statusNames[status] || status.replaceAll("_", " ")}
    </span>
  );
}
function Problem({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div className="problem" role="alert">
      {message}{" "}
      {retry && (
        <button className="text-btn" onClick={retry}>
          Try again
        </button>
      )}
    </div>
  );
}
function Header({
  title,
  subtitle,
  action,
}: {
  title: string;
  subtitle?: string;
  action?: React.ReactNode;
}) {
  return (
    <header className="page-header">
      <div>
        <h1>{title}</h1>
        {subtitle && <p>{subtitle}</p>}
      </div>
      {action}
    </header>
  );
}
function Stats({ entries }: { entries: [string, number][] }) {
  return (
    <div className="stats">
      {entries.map(([label, n]) => (
        <div key={label}>
          <span>{label}</span>
          <strong>{format(n)}</strong>
        </div>
      ))}
    </div>
  );
}
function Dashboard() {
  const { data, error, reload } = useResource<Campaign[]>(base, pollList);
  return (
    <>
      <Header
        title="Campaigns"
        subtitle="Manage your lead lists and qualification runs."
        action={
          <a href="#new" className="primary">
            + Create campaign
          </a>
        }
      />
      {error && <Problem message={error} retry={reload} />}
      {data ? (
        <>
          <Stats
            entries={[
              ["Campaigns", data.length],
              [
                "In progress",
                data.filter((c) => isProcessing(c.status)).length,
              ],
              ["Completed", data.filter((c) => c.status === "complete").length],
            ]}
          />
          <section className="panel">
            <h2>
              Campaign directory <span className="count">{data.length}</span>
            </h2>
            {data.length ? (
              <div className="scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Campaign name</th>
                      <th>Imported leads</th>
                      <th>Status</th>
                      <th>Created</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.map((c) => (
                      <tr key={c.id}>
                        <td>
                          <a
                            className="campaign-link"
                            href={"#campaign/" + encodeURIComponent(c.id)}
                          >
                            {c.name}
                          </a>
                        </td>
                        <td>{format(c.total)}</td>
                        <td>
                          <Badge status={c.status} />
                        </td>
                        <td>{date(c.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="empty">
                <i className="file-icon" aria-hidden="true" />
                <h3>Create your first campaign</h3>
                <p>
                  Bring a leads CSV and an ideal customer profile to start
                  qualifying contacts.
                </p>
                <a href="#new" className="secondary">
                  Create campaign
                </a>
              </div>
            )}
          </section>
        </>
      ) : (
        !error && <p role="status">Loading campaigns…</p>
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
  const [file, setFile] = useState("");
  const id = useId();
  return (
    <div>
      <label htmlFor={id}>{label}</label>
      <div className="upload">
        <i className="file-icon" aria-hidden="true" />
        <strong>
          {file || "Choose a " + accept.slice(1).toUpperCase() + " file"}
        </strong>
        <span>{hint}</span>
        <input
          id={id}
          type="file"
          name={name}
          accept={accept}
          required
          onChange={(e) => setFile(e.target.files?.[0]?.name || "")}
        />
      </div>
    </div>
  );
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
      const { id } = await request<{ id: string }>(base, {
        method: "POST",
        body,
      });
      location.hash = "campaign/" + encodeURIComponent(id);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }
  return (
    <>
      <Header
        title="Create campaign"
        subtitle="Upload a lead list and the profile you want to qualify it against."
      />
      <form className="panel form-panel" onSubmit={submit}>
        <fieldset disabled={busy}>
          <div>
            <label htmlFor="campaign-name">Campaign name</label>
            <input
              id="campaign-name"
              name="name"
              placeholder="e.g. Honeybadger · Technology"
              required
              maxLength={120}
              pattern=".*\S.*"
            />
          </div>
          <Upload
            label="Leads CSV"
            name="csv"
            accept=".csv"
            hint="Up to 100,000 records · 160 MB maximum"
          />
          <Upload
            label="Ideal customer profile"
            name="pdf"
            accept=".pdf"
            hint="PDF with selectable text · 8 MB maximum"
          />
          {error && <Problem message={error} />}
          <div className="actions">
            <a className="secondary" href="#campaigns">
              Cancel
            </a>
            <button className="primary">
              {busy ? "Uploading…" : "Create campaign"}
            </button>
          </div>
        </fieldset>
      </form>
    </>
  );
}
function Progress({ c }: { c: Detail }) {
  const current = stageIndex.indexOf(c.resume_stage || c.status);
  const n = c.counts;
  const batches: Record<string, [number, number]> = {
    company: [n.company_fit + n.company_no_fit, n.clean],
    title: [n.title_fit + n.title_no_fit, n.company_fit],
    finalizing: [n.qualified + n.personal + n.mismatch, n.title_fit],
  };
  const batch = batches[c.status];
  return (
    <section className="panel">
      <h2>Qualification progress</h2>
      <ol className="steps">
        {stageNames.map((stage, i) => (
          <li
            key={stage}
            className={i < current ? "done" : i === current ? "active" : ""}
          >
            <span aria-hidden="true">{i < current ? "✓" : i + 1}</span>
            {stage}
          </li>
        ))}
      </ol>
      {batch && (
        <div className="stage-meter">
          <label htmlFor="stage-progress">
            {statusNames[c.status]} · {format(batch[0])} of {format(batch[1])}{" "}
            leads checked
          </label>
          <progress
            id="stage-progress"
            value={batch[0]}
            max={Math.max(1, batch[1])}
          />
        </div>
      )}
    </section>
  );
}
const breakdown = [
  ["total", "Imported rows"],
  ["parse_error", "Import errors"],
  ["blank", "Blank emails"],
  ["malformed", "Malformed emails"],
  ["duplicate", "Duplicate emails"],
  ["clean", "After preprocessing"],
  ["company_fit", "Company fit"],
  ["company_no_fit", "Company no fit"],
  ["title_fit", "Title fit"],
  ["title_no_fit", "Title no fit"],
  ["personal", "Personal email"],
  ["mismatch", "Domain mismatch"],
  ["qualified", "Final qualified leads"],
];
function Overview({ c }: { c: Detail }) {
  return (
    <>
      <Progress c={c} />
      <Stats
        entries={[
          ["Imported leads", c.counts.total],
          ["After cleaning", c.counts.clean],
          ["Qualified leads", c.counts.qualified],
        ]}
      />
      <section className="panel">
        <h2>Processing breakdown</h2>
        <dl className="breakdown">
          {breakdown.map(([key, label]) => (
            <div key={key}>
              <dt>{label}</dt>
              <dd>{format(c.counts[key])}</dd>
            </div>
          ))}
        </dl>
      </section>
    </>
  );
}
function Prompts({ c, reload }: { c: Detail; reload: () => void }) {
  const [company, setCompany] = useState(c.company_prompt || "");
  const [title, setTitle] = useState(c.title_prompt || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const editable = c.status === "review";
  const resumable = ["failed", "paused"].includes(c.status);
  async function start(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await request(detailPath(c.id) + "/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ company_prompt: company, title_prompt: title }),
      });
      reload();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="panel form-panel" onSubmit={start}>
      <h2>Qualification prompts</h2>
      <p className="form-intro">
        {editable
          ? "Review the criteria extracted from the profile. Saved edits apply to this run."
          : "The criteria used to evaluate this campaign."}
      </p>
      <fieldset disabled={busy}>
        <div>
          <label htmlFor="company-prompt">Company-fit prompt</label>
          <textarea
            id="company-prompt"
            value={company}
            onChange={(e) => setCompany(e.target.value)}
            readOnly={!editable}
            required={editable}
            rows={7}
            maxLength={30000}
          />
        </div>
        <div>
          <label htmlFor="title-prompt">Title-fit prompt</label>
          <textarea
            id="title-prompt"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            readOnly={!editable}
            required={editable}
            rows={7}
            maxLength={30000}
          />
        </div>
        {error && <Problem message={error} />}
        {(editable || resumable) && (
          <div className="actions">
            <button
              className="primary"
              disabled={editable && (!company.trim() || !title.trim())}
            >
              {busy
                ? "Starting…"
                : resumable
                  ? c.status === "paused"
                    ? "Resume processing"
                    : "Retry processing"
                  : "Save & start qualification"}
            </button>
          </div>
        )}
      </fieldset>
    </form>
  );
}
function LeadPage({
  url,
  page,
  setPage,
}: {
  url: string;
  page: number;
  setPage: (n: number) => void;
}) {
  const { data, error, reload } = useResource<{ rows: Lead[]; total: number }>(
    url,
    neverPoll,
  );
  if (error) return <Problem message={error} retry={reload} />;
  if (!data) return <p className="inset">Loading leads…</p>;
  return (
    <>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              {[
                "Row",
                "Email",
                "First name",
                "Company",
                "Title",
                "Company fit",
                "Title fit",
                "Outcome",
              ].map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.rows.map((row) => (
              <tr key={row.line}>
                <td>{row.line}</td>
                <td>{row.email || "—"}</td>
                <td>{row.first_name || "—"}</td>
                <td>{row.company || "—"}</td>
                <td>{row.title || "—"}</td>
                <td>
                  <Badge status={row.company_fit} />
                </td>
                <td>
                  <Badge status={row.title_fit} />
                </td>
                <td>
                  <Badge status={row.status} />
                  {row.parse_message && <small> {row.parse_message}</small>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!data.total && <p className="inset muted">No leads match this view.</p>}
      <div className="pager">
        <span>
          {format(data.total)} leads · Page {page} of{" "}
          {Math.max(1, Math.ceil(data.total / 50))}
        </span>
        <div>
          <button
            className="secondary"
            disabled={page === 1}
            onClick={() => setPage(page - 1)}
          >
            Previous
          </button>
          <button
            className="secondary"
            disabled={page * 50 >= data.total}
            onClick={() => setPage(page + 1)}
          >
            Next
          </button>
        </div>
      </div>
    </>
  );
}
function Leads({ c }: { c: Detail }) {
  const [filters, setFilters] = useState({status: "", company_fit: "", title_fit: ""});
  const [page, setPage] = useState(1);
  const url = detailPath(c.id) + "/leads?" + new URLSearchParams({...filters, page: String(page)});
  function changeFilter(key: keyof typeof filters, value: string) {
    setFilters(current => ({...current, [key]: value}));
    setPage(1);
  }
  return (
    <section className="panel">
      <div className="table-tools">
        <label>
          Outcome{" "}
          <select
            value={filters.status}
            onChange={e => changeFilter("status", e.target.value)}
          >
            <option value="">All leads</option>
            {["qualified","blank","malformed","duplicate","parse_error","company_no_fit","title_no_fit","personal","mismatch"].map(value =>
              <option key={value} value={value}>{statusNames[value]}</option>)}
          </select>
        </label>
        {(["company_fit", "title_fit"] as const).map(key => (
          <label key={key}>{key === "company_fit" ? "Company fit" : "Title fit"}{" "}
            <select value={filters[key]} onChange={e => changeFilter(key,e.target.value)}>
              <option value="">All</option>
              <option value="fit">Fit</option>
              <option value="no_fit">No fit</option>
              <option value="unscored">Unscored</option>
            </select>
          </label>
        ))}
        {c.status === "complete" && (
          <a className="secondary" href={detailPath(c.id) + "/export"} download>
            Export qualified CSV
          </a>
        )}
      </div>
      <LeadPage
        key={url + ":" + c.status}
        url={url}
        page={page}
        setPage={setPage}
      />
    </section>
  );
}
function CampaignPage({ id }: { id: string }) {
  const {
    data: c,
    error,
    reload,
  } = useResource<Detail>(detailPath(id), pollCampaign);
  const [selected, setSelected] = useState("");
  const [pausing, setPausing] = useState(false);
  const [pauseError, setPauseError] = useState("");
  if (!c)
    return error ? (
      <Problem message={error} retry={reload} />
    ) : (
      <p>Loading campaign…</p>
    );
  const tab =
    selected ||
    (["review", "failed"].includes(c.status) ? "Prompts" : "Overview");
  async function pause() {
    setPausing(true);
    setPauseError("");
    try {
      await request(detailPath(id) + "/pause", { method: "POST" });
      reload();
    } catch (err) {
      setPauseError((err as Error).message);
    } finally {
      setPausing(false);
    }
  }
  return (
    <>
      <Header
        title={c.name}
        subtitle={"Created " + date(c.created_at)}
        action={<Badge status={c.status} />}
      />
      {pauseError && <Problem message={pauseError} />}
      {error && <Problem message={error} retry={reload} />}
      {c.error && <Problem message={c.error} />}
      <nav aria-label="Campaign sections" className="tabs">
        {["Overview", "Prompts", "Files", "Leads"].map((t) => (
          <button
            aria-current={tab === t ? "page" : undefined}
            key={t}
            onClick={() => setSelected(t)}
          >
            {t}
          </button>
        ))}
      </nav>
      {tab === "Overview" && (
        <>
          {["company", "title", "finalizing"].includes(c.status) && (
            <button
              className="secondary review-button"
              disabled={pausing}
              onClick={pause}
            >
              {pausing ? "Pausing after current batch…" : "Pause processing"}
            </button>
          )}
          {["paused", "failed"].includes(c.status) && (
            <button
              className="primary review-button"
              onClick={() => setSelected("Prompts")}
            >
              {c.status === "paused" ? "Resume campaign" : "Review failed run"}
            </button>
          )}
          {c.status === "review" && (
            <button
              className="primary review-button"
              onClick={() => setSelected("Prompts")}
            >
              Review prompts
            </button>
          )}
          <Overview c={c} />
        </>
      )}
      {tab === "Prompts" && (
        <Prompts
          key={c.status}
          c={c}
          reload={() => {
            setSelected("Overview");
            reload();
          }}
        />
      )}
      {tab === "Leads" && <Leads c={c} />}
      {tab === "Files" && (
        <section className="panel">
          <h2>Source files</h2>
          <dl className="breakdown">
            <div>
              <dt>Leads CSV</dt>
              <dd>{c.csv_name}</dd>
            </div>
            <div>
              <dt>Ideal customer profile</dt>
              <dd>{c.pdf_name}</dd>
            </div>
          </dl>
        </section>
      )}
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
  const id = hash.startsWith("campaign/") ? hash.slice(9) : "";
  const page =
    hash === "new" ? "Create campaign" : id ? "Campaign detail" : "Campaigns";
  useEffect(() => {
    document.title = page + " · Lead Desk";
  }, [page]);
  return (
    <div className="layout">
      <a
        href="#main-content"
        className="skip"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById("main-content")?.focus();
        }}
      >
        Skip to content
      </a>
      <aside>
        <a className="brand" href="#campaigns">
          <i aria-hidden="true" className="brand-mark">
            <b />
            <b />
            <b />
          </i>
          Lead Desk
        </a>
        <a className="side-link" href="#campaigns">
          <i aria-hidden="true">▦</i> Campaigns
        </a>
      </aside>
      <div className="content">
        <div className="crumb">
          <a href="#campaigns">Workspace</a>
          <span>/</span>
          {id || hash === "new" ? (
            <>
              <a href="#campaigns">Campaigns</a>
              <span>/</span>
              {page}
            </>
          ) : (
            "Campaigns"
          )}
        </div>
        <main tabIndex={-1} id="main-content">
          {hash === "new" ? (
            <Create />
          ) : id ? (
            <CampaignPage key={id} id={id} />
          ) : (
            <Dashboard />
          )}
        </main>
      </div>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);

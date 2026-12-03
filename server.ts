import express, { type Request, type Response, type NextFunction } from 'express'
import multer from 'multer'
import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { PDFParse } from 'pdf-parse'
import pg from 'pg'
import { readCsv, preprocess } from './pipeline.ts'
import { retryTitleEvidence, runWorker } from './worker.ts'
import { pool, usagePool } from './database.ts'
import { campaignUsage, parseTokenBudget } from './usage.ts'
import { send } from '@vercel/queue'
import { addChunkRoutes, readChunkedFiles, type ImportFile } from './uploads.ts'

const app = express()
const worker = process.env.VERCEL ? null : runWorker(pool,usagePool)
async function wake(id: string) {
  if (worker) return worker.wake()
  try { await send('qualification', {id}) }
  catch {
    await pool.query("UPDATE campaigns SET resume_stage=status,status='failed',error='Queue unavailable. Retry processing.' WHERE id=$1 AND status IN ('preparing','company','title','finalizing')",[id])
  }
}
const upload = multer({ dest: tmpdir(), limits: { files: 2, fields: 2, parts: 5, fieldSize: 512, fileSize: 160 * 1024 ** 2 } })
const bad = (message: string, status = 400) => Object.assign(new Error(message), { status })
app.disable('x-powered-by')
app.use('/api', (req, res, next) => {
  if (!['GET','HEAD'].includes(req.method) && req.headers.origin && new URL(req.headers.origin).host !== req.headers.host)
    return res.status(403).json({ error: 'This request must come from the campaign workspace.' })
  const token = req.headers.cookie?.match(/(?:^|;\s*)workspace=([a-f0-9]{64})(?:;|$)/)?.[1]
  res.locals.owner = token || randomBytes(32).toString('hex')
  if (!token) res.cookie('workspace', res.locals.owner, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 90 * 86400000 })
  res.set('Cache-Control', 'no-store')
  next()
})
app.use(express.json({ limit: '120kb' }))
addChunkRoutes(app,pool)
app.get('/api/campaigns', async (_req, res) => {
  const result = await pool.query(`SELECT c.id,c.name,c.created_at,c.status,count(l.line)::int total
    FROM campaigns c LEFT JOIN leads l ON l.campaign_id=c.id WHERE c.owner=$1
    GROUP BY c.id ORDER BY c.created_at DESC`, [res.locals.owner])
  res.json(result.rows)
})

app.post('/api/campaigns', upload.fields([{name:'csv',maxCount:1},{name:'pdf',maxCount:1}]), async (req, res) => {
  const files = req.is('application/json') ? await readChunkedFiles(req,res,pool) : req.files as Record<string,ImportFile[]> || {}
  const csv = files.csv?.[0], pdf = files.pdf?.[0]
  try {
    const name = String(req.body.name || '').trim()
    const tokenBudget = parseTokenBudget(req.body.token_budget)
    if (!name || name.length > 120 || !csv || !pdf) throw bad('Enter a campaign name (1–120 characters) and choose both files.')
    if (pdf.size > 8 * 1024 ** 2) throw bad('The ICP must be at most 8 MB.')
    let icp: string
    try {
      const parser = new PDFParse({ data: await readFile(pdf.path) })
      try { icp = (await parser.getText()).text.replace(/-- \d+ of \d+ --/g,'').trim() }
      finally { await parser.destroy() }
    } catch { throw bad('The ICP could not be opened. Upload a readable, unlocked PDF.') }
    if (!icp || icp.length > 80000) throw bad('Use a text-based ICP PDF containing up to 80,000 characters.')
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const { rows: [campaign] } = await client.query(`INSERT INTO campaigns(owner,name,csv_name,pdf_name,icp_text,token_budget)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [res.locals.owner,name,csv.originalname,pdf.originalname,icp,tokenBudget])
      const seen = new Set<string>()
      let headers: string[] = [], count = 0
      const batch: object[] = []
      async function flush() {
        if (!batch.length) return
        await client.query(`INSERT INTO leads(campaign_id,line,email,first_name,company,title,status,original,parse_message)
          SELECT $1,r.* FROM jsonb_to_recordset($2) AS r(line int,email text,first_name text,company text,title text,status text,original jsonb,parse_message text)`,
          [campaign.id, JSON.stringify(batch)])
        batch.length = 0
      }
      for await (const record of readCsv(createReadStream(csv.path), columns => { headers = columns })) {
        if (++count > 100000) throw bad('Split files larger than 100,000 records into smaller campaigns.')
        const row = record.data
        const original = { ...row }
        const reason = record.error ? null : preprocess(row,seen)
        const status = record.error ? 'parse_error' : reason?.replace('_email','') || 'pending'
        batch.push({ line: record.rowNumber,email: row.Email || '',first_name: row['First Name'] || '',
          company: row['Company Name'] || '',title: row.Title || '',status,original,parse_message:record.error })
        if (batch.length === 200) await flush()
      }
      await flush()
      await client.query('UPDATE campaigns SET headers=$1 WHERE id=$2',[headers,campaign.id])
      await client.query('COMMIT')
      await wake(campaign.id)
      res.status(201).json(campaign)
    } catch (err) {
      await client.query('ROLLBACK')
      if (err instanceof Error && /CSV|header/i.test(err.message) && !(err instanceof pg.DatabaseError)) throw bad(err.message)
      throw err
    } finally { client.release() }
  } finally { await Promise.allSettled(Object.values(files).flat().map(file => unlink(file.path))) }
})

app.use('/api/campaigns/:id', async (req,res,next) => {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(req.params.id)) throw bad('Campaign not found.',404)
  const result = await pool.query(`SELECT id,name,status,created_at,company_prompt,title_prompt,csv_name,pdf_name,error,resume_stage,retry_at,headers,token_budget
    FROM campaigns WHERE id=$1 AND owner=$2`, [req.params.id,res.locals.owner])
  if (!result.rowCount) throw bad('Campaign not found.',404)
  res.locals.campaign = result.rows[0]
  next()
})
app.get('/api/campaigns/:id', async (_req,res) => {
  const c = res.locals.campaign
  const counts: Record<string,number> = Object.fromEntries(
    'total clean company_fit company_no_fit company_uncertain title_fit title_no_fit title_uncertain qualified blank malformed duplicate personal mismatch parse_error'.split(' ').map(k=>[k,0]))
  const {rows} = await pool.query('SELECT status,company_fit,title_fit,count(*)::int n FROM leads WHERE campaign_id=$1 GROUP BY 1,2,3',[c.id])
  for (const row of rows) {
    counts.total += row.n
    if (!['blank','duplicate','malformed','parse_error'].includes(row.status)) counts.clean += row.n
    if (row.company_fit) counts['company_'+row.company_fit] += row.n
    if (row.title_fit) counts['title_'+row.title_fit] += row.n
    if (['blank','duplicate','malformed','parse_error','qualified','personal','mismatch','company_uncertain','title_uncertain'].includes(row.status)) counts[row.status] += row.n
  }
  if (['preparing','company','title','finalizing'].includes(c.status)) {
    const scored = await pool.query(`SELECT count(*) FILTER (WHERE stage='company')::int companies_scored,
      count(*) FILTER (WHERE stage='title')::int titles_scored FROM fit_cache WHERE campaign_id=$1`, [c.id])
    Object.assign(counts, scored.rows[0])
  }
  res.json({...c,counts,usage:await campaignUsage(pool,c.id,res.locals.owner)})
})
app.post('/api/campaigns/:id/start', async (req,res) => {
  const c = res.locals.campaign
  const tokenBudget = parseTokenBudget(req.body?.token_budget === undefined ? c.token_budget : req.body.token_budget)
  let result
  if (c.status === 'failed' || c.status === 'paused') {
    result = await pool.query("UPDATE campaigns SET status=resume_stage,error='',token_budget=$2 WHERE id=$1 AND status IN ('failed','paused') AND resume_stage IS NOT NULL",[c.id,tokenBudget])
  } else {
    const {company_prompt: company, title_prompt: title} = req.body || {}
    if (![company,title].every(s=>typeof s==='string' && s.trim() && s.length<=30000)) throw bad('Both prompts must contain 1–30,000 characters.')
    result = await pool.query("UPDATE campaigns SET status='company',company_prompt=$2,title_prompt=$3,token_budget=$4 WHERE id=$1 AND status='review'",[c.id,company.trim(),title.trim(),tokenBudget])
  }
  if (!result.rowCount) throw bad('Campaign stage changed. Refresh to see its progress.',409)
  await wake(c.id)
  res.json({id:c.id})
})
app.post('/api/campaigns/:id/pause', async (_req,res) => {
  const id = res.locals.campaign.id
  const result = await pool.query("UPDATE campaigns SET resume_stage=status,status='paused' WHERE id=$1 AND status IN ('preparing','company','title','finalizing')",[id])
  if (!result.rowCount) throw bad('This campaign is no longer processing.',409)
  res.json({id})
})
app.post('/api/campaigns/:id/retry-company', async (_req,res) => {
  const {id} = res.locals.campaign
  const result = await pool.query(`with restarted as (
    update campaigns set status='company',error='',resume_stage=null,retry_at=null
    where id=$1 and status='complete'
      and exists (select 1 from leads where campaign_id=$1 and status='company_uncertain')
    returning id
  )
  update leads set status='pending' from restarted
  where leads.campaign_id=restarted.id and leads.status='company_uncertain'`,[id])
  if (!result.rowCount) throw bad('No completed company-evidence rows are available to retry.',409)
  await wake(id)
  res.json({id})
})
app.post('/api/campaigns/:id/retry-title', async (_req,res) => {
  const {id} = res.locals.campaign
  if (!await retryTitleEvidence(pool,id)) throw bad('No completed title-evidence rows are available to retry.',409)
  await wake(id)
  res.json({id})
})
app.get('/api/campaigns/:id/leads', async (req,res) => {
  const campaign = res.locals.campaign, id = campaign.id, status = String(req.query.status || '')
  const page = Math.max(1, Math.min(100000, parseInt(String(req.query.page)) || 1))
  const companyFit = String(req.query.company_fit || ''), titleFit = String(req.query.title_fit || '')
  if (![companyFit,titleFit].every(value => ['', 'fit', 'no_fit', 'unscored'].includes(value))) throw bad('Invalid fit filter.')
  const where = `WHERE campaign_id=$1 AND ($2='' OR status=$2)
    AND ($3='' OR coalesce(company_fit,'unscored')=$3)
    AND ($4='' OR coalesce(title_fit,'unscored')=$4)`
  const filters = [id,status,companyFit,titleFit]
  const {rows} = await pool.query(`SELECT line,email,first_name,company,title,company_fit,title_fit,status,parse_message FROM leads ${where} ORDER BY line LIMIT 50 OFFSET $5`,[...filters,(page-1)*50])
  const total = await pool.query('SELECT count(*)::int n FROM leads '+where,filters)
  const unscored = (stage:'company'|'title', needsScoring:boolean) => !needsScoring ? 'not_evaluated'
    : campaign.status==='failed' && campaign.resume_stage===stage ? 'processing_error' : 'pending'
  res.json({rows:rows.map(row=>({...row,
    company_state:row.company_fit ?? (row.status==='company_uncertain'?'insufficient_evidence':unscored('company',row.status==='pending')),
    title_state:row.title_fit ?? (row.status==='title_uncertain'?'insufficient_evidence':unscored('title',row.status==='company_pass')),
  })),total:total.rows[0].n})
})
app.get('/api/campaigns/:id/export', async (req,res) => {
  const c = res.locals.campaign
  if (c.status!=='complete') throw bad('The export is available once processing finishes.',409)
  const headers: string[] = c.headers
  res.attachment('qualified-leads.csv').type('text/csv')
  function csvLine(values: string[]) {
    return values.map(v => {
      const safe = /^[\s]*[=+@-]|^[\t\r]/.test(v) ? "'"+v : v
      return '"'+safe.replaceAll('"','""')+'"'
    }).join(',')+'\r\n'
  }
  res.write('\uFEFF'+csvLine(headers))
  let after = 0
  const signal = new AbortController()
  res.on('close',()=>signal.abort())
  while (!res.destroyed) {
    const {rows} = await pool.query("SELECT line,cleaned FROM leads WHERE campaign_id=$1 AND status='qualified' AND line>$2 ORDER BY line LIMIT 200",[c.id,after])
    if (!rows.length) break
    if (!res.write(rows.map(row=>csvLine(headers.map(key=>row.cleaned[key] || ''))).join(''))) await once(res,'drain',{signal:signal.signal})
    after = rows.at(-1).line
  }
  res.end()
})
app.use(express.static('dist'))
app.use((err: Error & {status?:number}, _req: Request,res: Response,next: NextFunction) => {
  if (res.headersSent) return next(err)
  const status = err instanceof multer.MulterError ? 400 : err.status || 500
  if (status>=500) console.error('Request failed:',err.name)
  res.status(status).json({error:status>=500?'Could not complete the request. Check the server connection and retry.':err.message})
})
export default app
const host = process.env.HOST || '0.0.0.0'
if (!process.env.VERCEL) {
const server = app.listen(Number(process.env.PORT || 3000), host, () => {
  const address = server.address()
  if (address && typeof address === 'object') {
    const browserHost = ['0.0.0.0', '::'].includes(host) ? 'localhost' : host.includes(':') ? `[${host}]` : host
    console.log(`Lead Desk is running at http://${browserHost}:${address.port}/`)
  }
})
}

import express, {type Express, type Request, type Response} from 'express'
import {randomUUID} from 'node:crypto'
import {open,unlink} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import type {Pool} from 'pg'

// Each part fits a Vercel request. Different instances can accept successive parts.
const chunkBytes = 2 * 1024 * 1024
const limits = {csv:160 * 1024 * 1024,pdf:8 * 1024 * 1024}
const validId = (id:unknown) => typeof id==='string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)
const invalid = (message:string) => Object.assign(new Error(message),{status:400})

export function addChunkRoutes(app:Express,pool:Pool) {
  app.put('/api/campaigns/uploads/:id/:kind/:index', express.raw({type:'application/octet-stream',limit:chunkBytes}), async(req,res)=>{
    const {id,kind,index} = req.params
    if (!validId(id) || (kind!=='csv' && kind!=='pdf') || !/^\d+$/.test(index) ||
      Number(index)>=limits[kind]/chunkBytes || !Buffer.isBuffer(req.body) || !req.body.length) throw invalid('Invalid upload part.')
    if (Number(index)===0) await pool.query("DELETE FROM upload_parts WHERE created_at < now()-interval '1 hour'")
    await pool.query(`INSERT INTO upload_parts(owner,upload_id,kind,part,bytes) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (owner,upload_id,kind,part) DO UPDATE SET bytes=excluded.bytes`,[res.locals.owner,id,kind,index,req.body])
    res.status(204).end()
  })
}

export type ImportFile = {path:string; originalname:string; size:number}
export async function readChunkedFiles(req:Request,res:Response,pool:Pool): Promise<Record<string,ImportFile[]>> {
  const {uploadId}=req.body
  if(!validId(uploadId)) throw invalid('Invalid upload reference.')
  const files:Record<string,ImportFile[]>={}
  try {
    for(const kind of ['csv','pdf'] as const){
      const meta=req.body[kind]
      if(!meta || typeof meta.name!=='string' || !meta.name.trim() || meta.name.length>255 ||
        !Number.isSafeInteger(meta.size) || meta.size<1 || meta.size>limits[kind]) throw invalid('Invalid upload metadata.')
      const path=join(tmpdir(),randomUUID())
      const file=await open(path,'wx')
      files[kind]=[{path,size:meta.size,originalname:meta.name}]
      try{
        for(let offset=0;offset<meta.size;offset+=chunkBytes){
          const {rows}=await pool.query('SELECT bytes FROM upload_parts WHERE owner=$1 AND upload_id=$2 AND kind=$3 AND part=$4',
            [res.locals.owner,uploadId,kind,offset/chunkBytes])
          if(rows[0]?.bytes.length!==Math.min(chunkBytes,meta.size-offset)) throw invalid('Upload incomplete. Select the files and upload again.')
          await file.writeFile(rows[0].bytes)
        }
      } finally {await file.close()}
    }
    await pool.query('DELETE FROM upload_parts WHERE owner=$1 AND upload_id=$2',[res.locals.owner,uploadId])
    return files
  }catch(err){
    await Promise.allSettled(Object.values(files).flat().map(f=>unlink(f.path)))
    throw err
  }
}

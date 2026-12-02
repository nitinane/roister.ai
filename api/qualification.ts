import {handleCallback, send} from '@vercel/queue'
import {pool,usagePool} from '../database.ts'
import {processNext} from '../worker.ts'

export const POST = handleCallback<{id:string}>(async ({id}) => {
  const next = await processNext(pool, null, id, usagePool)
  if (next) await send('qualification', {id}, {delaySeconds:Math.min(next.delaySeconds,3600)})
})

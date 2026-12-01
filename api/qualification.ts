import {handleCallback, send} from '@vercel/queue'
import {pool} from '../database.ts'
import {processNext} from '../worker.ts'

export const POST = handleCallback<{id:string}>(async ({id}) => {
  const next = await processNext(pool, null, id)
  if (next) await send('qualification', {id}, {delaySeconds:Math.min(next.delaySeconds,3600)})
})

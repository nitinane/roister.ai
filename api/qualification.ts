import {handleCallback, send} from '@vercel/queue'
import {pool} from '../database.ts'
import {processNext} from '../worker.ts'

export const POST = handleCallback<{id:string}>(async ({id}) => {
  if (await processNext(pool, null, id)) await send('qualification', {id})
})

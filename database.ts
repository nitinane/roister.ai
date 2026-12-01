import pg from 'pg'
import {readFile} from 'node:fs/promises'
import {resolve} from 'node:path'

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL before starting.')
export const pool = new pg.Pool({connectionString: process.env.DATABASE_URL, max: 6})
await pool.query(await readFile(resolve('schema.sql'), 'utf8'))

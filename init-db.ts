import {readFile} from 'node:fs/promises'
import {pool} from './database.ts'

try {
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8')
  const db = await pool.connect()
  try {
    await db.query('begin')
    await db.query("select pg_advisory_xact_lock(hashtextextended('roister-schema:' || current_schema(), 0))")
    await db.query(schema)
    await db.query('commit')
  } catch (error) {
    await db.query('rollback').catch(() => {})
    throw error
  } finally {
    db.release()
  }
} finally {
  await pool.end()
}

import {readFile} from 'node:fs/promises'
import {pool} from './database.ts'

try {
  await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
} finally {
  await pool.end()
}

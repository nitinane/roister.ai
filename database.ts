import pg from 'pg'

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL before starting.')
export const pool = new pg.Pool({connectionString: process.env.DATABASE_URL, max: 6})
// Workers can hold all application connections while waiting for request reservations.
export const usagePool = new pg.Pool({connectionString: process.env.DATABASE_URL, max: 2, allowExitOnIdle: true})

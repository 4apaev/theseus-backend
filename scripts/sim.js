import { DB } from '@theseus/db'
import { run, parseArgs } from '@theseus/sim'

import { restock } from '#market/restock.js'

/*  the cli. the harness lives in packages/sim.
    npm run sim -- --players 30 --minutes 10 --seed 42

    every run starts with the same stock, so 2 runs compare.  */

const opt  = parseArgs()
const pool = DB.create({ schema: 'market' })

console.log('sim ⋮ restocked %d markets', await restock(pool, DB.transact))
await pool.end()

const { html, broken } = await run(opt)
console.log('sim ⋮ report %s', html)

// a broken invariant fails the run, so this drops into ci unchanged
process.exit(+!!broken.length)

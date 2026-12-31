import { Outbox              } from '@theseus/db'
import { createEmitter       } from '@theseus/kafka'
import { eventTree   as EVT  } from '@theseus/contracts'
import { universe    as Uni  } from '@theseus/domain'

import { quote, stockFor } from './seed.js'

const emit = createEmitter('market-service')

/**
 * puts every station:good back at its natural stock level.
 * drift does this only for the goods a station makes or uses,
 * so a run of the sim leaves the others low, and the next run
 * starts in a different market.
 *
 * @param  {import('pg').Pool} pool
 * @param  {typeof import('@theseus/db').DB.transact} transact
 * @return {Promise<number>} the count of changed rows
 */
export function restock(pool, transact) {

    return transact(pool, async client => {
        const { rows } = await client.query(`SELECT stid, gid, stock, target FROM station_inventory FOR UPDATE`)
        const events = []

        for (const row of rows) {
            const station = Uni.nodes.get(row.stid)
            const level   = station && stockFor(station, row.gid)
            station && level !== +row.stock && events.push(await restockOne(client, row, level))
        }

        events.length && await Outbox.write(client, events)
        return events.length
    })
}

/**
 * sets the stock and the prices of one station:good.
 *
 * @param  {import('pg').PoolClient} client
 * @param  {{ stid: string, gid: string, target: string }} row
 * @param  {number} level - the natural stock
 * @return {Promise<object>} the price event, for the outbox
 */
async function restockOne(client, { stid, gid, target }, level) {
    const { price_buy, price_sell } = quote(gid, level, +target)

    await client.query(`
        UPDATE station_inventory
           SET stock = $3, updated = now()
         WHERE stid = $1
           AND gid = $2
    `, [ stid, gid, level ])

    await client.query(`
        UPDATE markets
           SET price_buy = $3, price_sell = $4, updated = now()
         WHERE stid = $1
           AND gid = $2
    `, [ stid, gid, price_buy, price_sell ])

    return emit(EVT.market.price.changed, {
        aggregate_id  : stid,
        aggregate_type: 'market',
        payload       : { stid, gid, price_buy, price_sell },
    })
}

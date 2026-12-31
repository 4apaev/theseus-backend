import { Query } from '@theseus/db'

/*
    read models over the event log and market.trades. nothing here needs
    a sim run - point it at any database and it answers. the phase 4
    admin board wants the same numbers, so it imports this file instead
    of growing a second copy of the sql.

    one method per question, so a caller pays for the answer it asked
    for. see docs/phase.4.md "admin board ui".
*/

/** @typedef {{ schema: string, table: string, rows: number, inserted: number, updated: number }} TableCount */
const SCHEMAS = [ 'projection', 'market', 'ship', 'player', 'comms' ]

/**
 * every `since` is an iso timestamp: only rows after it count.
 *
 * @param  { import('pg').Pool } pool
 */
export function createAnalytics(pool) {
    const sql = Query(pool)

    return {

        // ── the log ──────────────────────────────────────────

        /**
         * @param  { string } since
         * @return { Promise<{ etype: string, count: number, lag_ms: string }[]> }
         */
        async events(since) {
            const { rows } = await sql`
                SELECT etype, count(*)::int AS count,
                       round(avg(extract(epoch FROM received - occurred) * 1000)::numeric, 1) AS lag_ms
                  FROM projection.event_log
                 WHERE received >= ${ since }
                 GROUP BY etype
                 ORDER BY count DESC`
            return rows
        },

        /**
         * a rejection says why. the string field is `reason`, the
         * module events carry `reasons`, an array - read both.
         *
         * @param  { string } since
         * @return { Promise<{ etype: string, reason: string, count: number }[]> }
         */
        async rejects(since) {
            const { rows } = await sql`
                SELECT etype,
                       coalesce(payload->>'reason', payload->'reasons'->>0, '(none given)') AS reason,
                       count(*)::int AS count
                  FROM projection.event_log
                 WHERE received >= ${ since }
                   AND etype LIKE '%rejected%'
                 GROUP BY 1, 2
                 ORDER BY count DESC`
            return rows
        },

        /**
         * the counters grow from the last reset of the database statistics.
         *
         * @return { Promise<TableCount[]> }
         */
        async tables() {
            const { rows } = await sql`
                SELECT schemaname AS schema, relname AS table, n_live_tup::int AS rows,
                       n_tup_ins::int AS inserted, n_tup_upd::int AS updated
                  FROM pg_stat_user_tables
                 WHERE schemaname = ANY(${ SCHEMAS })
                 ORDER BY n_live_tup DESC`
            return rows
        },

        // ── the map ──────────────────────────────────────────

        /**
         * @param  { string } since
         * @return { Promise<{ stid: string, visits: number }[]> }
         */
        async visits(since) {
            const { rows } = await sql`
                SELECT payload->>'stid' AS stid, count(*)::int AS visits
                  FROM projection.event_log
                 WHERE etype = 'ship.arrived.v1'
                   AND received >= ${ since }
                 GROUP BY 1
                 ORDER BY visits DESC`
            return rows
        },

        /**
         * one row per leg: an arrival closes a transit, a departure
         * closes a stay. a ship still flying counts neither.
         *
         * @param  { string } since
         * @return { Promise<{ handle: string, ship: string, transit_s: string, docked_s: string }[]> }
         */
        async clock(since) {
            const { rows } = await sql`
                WITH legs AS (
                    SELECT payload->>'sid' AS sid, etype, occurred,
                           lag(etype)    OVER w AS prev_type,
                           lag(occurred) OVER w AS prev_at
                      FROM projection.event_log
                     WHERE etype IN ('ship.departed.v1', 'ship.arrived.v1')
                       AND received >= ${ since }
                    WINDOW w AS (PARTITION BY payload->>'sid' ORDER BY occurred)
                )
                SELECT p.handle, s.name AS ship,
                       round(coalesce(sum(extract(epoch FROM occurred - prev_at))
                           FILTER (WHERE etype = 'ship.arrived.v1' AND prev_type = 'ship.departed.v1'), 0)::numeric, 1) AS transit_s,
                       round(coalesce(sum(extract(epoch FROM occurred - prev_at))
                           FILTER (WHERE etype = 'ship.departed.v1' AND prev_type = 'ship.arrived.v1'), 0)::numeric, 1) AS docked_s
                  FROM legs
                  JOIN projection.ships s USING (sid)
                  JOIN projection.players p ON p.pid = s.pid
                 GROUP BY 1, 2
                HAVING coalesce(sum(extract(epoch FROM occurred - prev_at)), 0) > 0
                 ORDER BY transit_s DESC`
            return rows
        },

        /**
         * the point of the whole game: a fast ship ages less than the galaxy.
         *
         * @param  { string } since
         * @return { Promise<{ handle: string, galaxy_years: string, ship_years: string, saved: string }[]> }
         */
        async relativity(since) {
            const { rows } = await sql`
                SELECT p.handle,
                       round(sum((e.payload->>'years_abs')::numeric), 2) AS galaxy_years,
                       round(sum((e.payload->>'years_rel')::numeric), 2) AS ship_years,
                       round(sum((e.payload->>'years_abs')::numeric)
                           - sum((e.payload->>'years_rel')::numeric), 2) AS saved
                  FROM projection.event_log e
                  JOIN projection.players p ON p.pid = e.payload->>'pid'
                 WHERE e.etype = 'ship.departed.v1'
                   AND e.received >= ${ since }
                 GROUP BY 1
                 ORDER BY saved DESC`
            return rows
        },

        // ── the money ────────────────────────────────────────

        /**
         * @param  { string } since
         * @return { Promise<{ handle: string, trades: number, buys: number, sells: number, units: number }[]> }
         */
        async traders(since) {
            const { rows } = await sql`
                SELECT p.handle, count(*)::int AS trades,
                       count(*) FILTER (WHERE t.side = 'buy')::int  AS buys,
                       count(*) FILTER (WHERE t.side = 'sell')::int AS sells,
                       sum(t.quantity)::int AS units
                  FROM market.trades t
                  JOIN projection.players p ON p.pid = t.pid
                 WHERE t.status = 'executed'
                   AND t.created >= ${ since }
                 GROUP BY 1
                 ORDER BY trades DESC`
            return rows
        },

        /**
         * @param  { string } since - players created after it
         * @param  { number } starter - STARTER_CREDITS
         * @return { Promise<{ handle: string, balance: string, profit: string }[]> }
         */
        async wallets(since, starter) {
            const { rows } = await sql`
                SELECT p.handle, round(w.balance, 2) AS balance,
                       round(w.balance - ${ starter }::numeric, 2) AS profit
                  FROM player.wallets w
                  JOIN projection.players p USING (pid)
                 WHERE p.created >= ${ since }
                 ORDER BY w.balance DESC`
            return rows
        },

        /**
         * a sell pays the player, a buy costs him. the same 2 sums
         * flip for the station, so one shape answers both sides.
         *
         * @param  { string } since
         * @return { Promise<{ gid: string, units: number, trades: number, player_profit: string }[]> }
         */
        async goods(since) {
            const { rows } = await sql`
                SELECT gid, sum(quantity)::int AS units, count(*)::int AS trades,
                       round(coalesce(sum(price_total) FILTER (WHERE side = 'sell'), 0)
                           - coalesce(sum(price_total) FILTER (WHERE side = 'buy'), 0), 2) AS player_profit
                  FROM market.trades
                 WHERE status = 'executed'
                   AND created >= ${ since }
                 GROUP BY 1
                 ORDER BY units DESC`
            return rows
        },

        /**
         * @param  { string } since
         * @return { Promise<{ stid: string, trades: number, station_profit: string }[]> }
         */
        async stations(since) {
            const { rows } = await sql`
                SELECT stid, count(*)::int AS trades,
                       round(coalesce(sum(price_total) FILTER (WHERE side = 'buy'), 0)
                           - coalesce(sum(price_total) FILTER (WHERE side = 'sell'), 0), 2) AS station_profit
                  FROM market.trades
                 WHERE status = 'executed'
                   AND created >= ${ since }
                 GROUP BY 1
                 ORDER BY station_profit DESC`
            return rows
        },
    }
}

/**
 * the rows written between 2 reads of `tables()`, the busiest table first.
 *
 * @param  { TableCount[] } before
 * @param  { TableCount[] } after
 * @return { Omit<TableCount, 'rows'>[] }
 */
export function written(before, after) {
    const old = new Map(before.map(t => [ `${ t.schema }.${ t.table }`, t ]))
    return after.map(({ schema, table, inserted, updated }) => {
        const was = old.get(`${ schema }.${ table }`)
        return { schema, table, inserted: inserted - (was?.inserted ?? 0), updated: updated - (was?.updated ?? 0) }
    })
        .filter(t => t.inserted || t.updated)
        .sort((a, b) => b.inserted + b.updated - a.inserted - a.updated)
}

/**
 * the 3 log views the report opens with.
 *
 * @param  { import('pg').Pool } pool
 * @param  { string } since
 * @param  { TableCount[] } before - `tables()` from the start of the run
 */
export async function dbStats(pool, since, before = []) {
    const a = createAnalytics(pool)
    const [ events, rejects, tables ] = await Promise.all([
        a.events(since),
        a.rejects(since),
        a.tables(),
    ])
    return { events, rejects, tables: written(before, tables) }
}

/**
 * what the players did to each other and to the map.
 *
 * @param  { import('pg').Pool } pool
 * @param  { string } since
 * @param  { number } starter - STARTER_CREDITS
 */
export async function gameStats(pool, since, starter) {
    const a = createAnalytics(pool)
    const [ visits, clock, traders, wallets, goods, stations, relativity ] = await Promise.all([
        a.visits(since),
        a.clock(since),
        a.traders(since),
        a.wallets(since, starter),
        a.goods(since),
        a.stations(since),
        a.relativity(since),
    ])
    return { visits, clock, traders, wallets, goods, stations, relativity }
}

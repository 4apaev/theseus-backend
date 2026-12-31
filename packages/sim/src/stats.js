/**
 * @typedef {{ method: string, path: string, status: number, ms: number }} Sample
 * @typedef {{ where: string, status: number | string, message: string }} Failure
 */

export class Stats {
    http     = /** @type { Sample[] } */ ([])
    asked    = /** @type { Record<string, number> } */ ({})
    answered = /** @type { Record<string, number> } */ ({})
    errors   = /** @type { Failure[] } */ ([])
    latency  = /** @type { { action: string, ms: number }[] } */ ([])
    thoughts = /** @type { object[] } */ ([])
    tries    = /** @type { any[] } */ ([])
    cast     = /** @type { Record<string, string> } */ ({})
    timeouts = 0

    /**
     * @param {string} method
     * @param {string} path
     * @param {number} status - 0 when no answer came
     * @param {number} ms
     */
    request(method, path, status, ms) {
        this.http.push({ method, path: mask(path), status, ms })
    }

    /**
     * the sim sent a command.
     *
     * @param {string} action
     */
    ask(action) {
        this.asked[ action ] = (this.asked[ action ] ?? 0) + 1
    }

    /**
     * the game answered a command with an event.
     *
     * @param {string} event_type
     * @param {string} action
     * @param {number} ms - from the command to the event
     */
    answer(event_type, action, ms) {
        this.answered[ event_type ] = (this.answered[ event_type ] ?? 0) + 1
        this.latency.push({ action, ms })
    }

    /**
     * @param {string} where - a path, or the name of a player kind
     * @param {number | string} status
     * @param {string} message
     */
    error(where, status, message) {
        this.errors.push({ where: mask(where), status, message })
    }
}

/**
 * ids differ per run - group by shape, not by value.
 *
 * @param  {string} path
 * @return {string}
 */
function mask(path) {
    return path
        .replace(/\/ship\/[^/]+/, '/ship/:sid')
        .replace(/\/station\/[^/]+/, '/station/:stid')
        .replace(/modules\/(?!preview)[^/?]+/, 'modules/:slot')
}

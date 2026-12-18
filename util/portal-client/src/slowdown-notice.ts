import type {HttpResponse} from '@subsquid/http-client'
import type {Logger} from '@subsquid/logger'

type Headers = Pick<HttpResponse['headers'], 'get' | 'has'>

const MINUTE_MS = 60 * 1000
const REMIND_AFTER_MS = 10 * MINUTE_MS

const USAGE_STATES = new Set(['within', 'over', 'unmetered'])

const USAGE_URL = 'https://portal.sqd.dev/app'

// A plan change can end the slowdown while the usage stays over the allowance.
const RECOVERY = 'Portal slowdown ended: all blocks at full speed'

function slowedBlocks(slowsRealTime: boolean): string {
    return slowsRealTime ? 'historical and real-time blocks' : 'historical blocks'
}

/**
 * Says when the reduced speed ends, with the reset time when the portal sends it. A reset at or
 * before the newest usage seen comes from an older answer and is already past.
 */
function slowdownEnd(headers: Headers, newestAsOf: number): string {
    let reset = Date.parse(headers.get('x-sqd-usage-reset') ?? '')
    if (Number.isNaN(reset) || reset <= newestAsOf) {
        return 'until the allowance resets or the plan changes'
    }

    // Round up: the speed is full again at the shown minute, not up to 59 seconds after it.
    let resetMinute = Math.ceil(reset / MINUTE_MS) * MINUTE_MS
    let resetAt = new Date(resetMinute).toISOString().slice(0, 16).replace('T', ' ')

    return `until the allowance resets on ${resetAt} UTC or the plan changes`
}

function warning(slowsRealTime: boolean, end: string): string {
    let realTimeSpeed = slowsRealTime ? 'reduced speed' : 'full speed'

    return `
==================================================================
⚠️  Portal data allowance used: ${slowedBlocks(slowsRealTime)} at reduced speed
------------------------------------------------------------------

Your organization used its data allowance for this period.

  Historical blocks:  reduced speed
  Real-time blocks:   ${realTimeSpeed}

The reduced speed lasts ${end}.

See usage and plans: ${USAGE_URL}
==================================================================
`
}

function reminder(slowsRealTime: boolean, end: string): string {
    let realTimeAtFullSpeed = slowsRealTime ? '' : ', real-time blocks at full speed'

    return (
        `Portal data allowance used: ${slowedBlocks(slowsRealTime)} at reduced speed${realTimeAtFullSpeed}. ` +
        `The reduced speed lasts ${end}. See usage and plans: ${USAGE_URL}`
    )
}

/**
 * Tells the user that the portal slows their streams because the organization used up its data
 * allowance. Every response carries the usage, so one instance serves all the streams of a client.
 */
export class SlowdownNotice {
    private over = false
    private newestAsOf = Number.NEGATIVE_INFINITY
    private warnedAt?: number

    constructor(private log?: Logger) {}

    observe(headers: Headers): void {
        let state = headers.get('x-sqd-usage-state')
        let asOf = Date.parse(headers.get('x-sqd-usage-as-of') ?? '')
        // A state that this SDK does not know says nothing about the speed, so it must not end a slowdown.
        if (state == null || !USAGE_STATES.has(state) || Number.isNaN(asOf)) return

        let newer = asOf > this.newestAsOf
        if (newer) this.newestAsOf = asOf

        // Over the allowance with no floor: the plan slows nothing.
        let over = state === 'over' && headers.has('x-sqd-usage-floor-bytes-per-sec')
        if (over !== this.over) {
            // The replicas of a portal learn about a change at different times, so an answer with
            // older usage must not undo it.
            if (!newer) return

            if (!over && this.warnedAt !== undefined) {
                this.log?.info(RECOVERY)
            }

            this.over = over
            this.warnedAt = undefined
        }

        let pacedSources = parsePacedSources(headers)
        let source = headers.get('x-sqd-data-source')
        let paced = source != null && pacedSources.includes(source)

        if (!over || !paced) return

        if (this.warnedAt === undefined || Date.now() - this.warnedAt >= REMIND_AFTER_MS) {
            let slowsRealTime = pacedSources.includes('real_time')
            let end = slowdownEnd(headers, this.newestAsOf)
            let line = this.warnedAt === undefined ? warning(slowsRealTime, end) : reminder(slowsRealTime, end)

            this.log?.warn(line)
            this.warnedAt = Date.now()
        }
    }
}

/** A portal that does not name the paced sources slows only the network, not real-time data. */
function parsePacedSources(headers: Headers): string[] {
    let pacedSources = headers.get('x-sqd-usage-paced-sources') ?? 'network'

    return pacedSources.split(',').map((paced) => paced.trim())
}

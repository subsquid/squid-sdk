import type {Logger} from '@subsquid/logger'
import {RecoveryValidationError} from './errors'
import type {RecoveryMetrics, Trigger} from './metrics'


export interface RecoveryJobSpec {
    trigger: Trigger
    /**
     * First block upstream lacks
     */
    from: number
    /**
     * Last block of a proven gap, inclusive; none for a missing next file
     */
    to?: number
    /**
     * Rescues the range into the raw bucket. Returns the last block stored, if any.
     */
    run(signal: AbortSignal): Promise<number | undefined>
}


export type RecoveryState =
    /** a job runs, maybe for this block */
    | 'running'
    /** upstream may still deliver: the delay for a missing next file has not passed */
    | 'waiting'
    /** a job for this block has just started */
    | 'started'
    /** a finished job already stored this block */
    | 'done'


export interface RecoveryOptions {
    /**
     * A missing next file is rescued only after upstream has delivered no new block for this long
     */
    endDelayMs: number
    /**
     * Pause after a failed (not invalid) job before the range is tried again
     */
    retryDelayMs: number
    metrics: RecoveryMetrics
    log: Logger
    now?: () => number
}


interface Range {
    from: number
    to?: number
}


function covers(range: Range, block: number): boolean {
    return range.from <= block && (range.to == null || block <= range.to)
}


/**
 * Runs at most one rescue job in the background and decides when one may start.
 *
 * Requests never wait for a job: a reader that lacks a block asks here, serves what it has and
 * ends; the writer retries and finds the rescued blocks in the raw bucket.
 */
export class Recovery {
    private job?: Range & {trigger: Trigger}
    // transient failures per range, each holding its range back for retryDelayMs
    private failures: (Range & {error: Error, at: number})[] = []
    // every range whose rescue failed validation stays failed until a restart
    private invalid: (Range & {error: RecoveryValidationError})[] = []
    private done: Range[] = []
    private upstreamHead = -1
    private lastUpstreamProgress: number
    private abort = new AbortController()
    private now: () => number

    constructor(private options: RecoveryOptions) {
        this.now = options.now ?? Date.now
        this.lastUpstreamProgress = this.now()
    }

    /**
     * Upstream delivered `block`: a new head restarts the missing-next-file delay
     */
    noteUpstreamBlock(block: number): void {
        if (block > this.upstreamHead) {
            this.upstreamHead = block
            this.lastUpstreamProgress = this.now()
        }
    }

    isRunning(): boolean {
        return this.job != null
    }

    /**
     * The reader cannot provide `spec.from`. Starts a job when allowed.
     *
     * @throws RecoveryValidationError of an earlier job that covered this block
     */
    request(spec: RecoveryJobSpec): RecoveryState {
        let block = spec.from
        let invalid = this.invalid.find(r => covers(r, block))
        if (invalid) throw invalid.error
        let now = this.now()
        this.failures = this.failures.filter(f => now - f.at < this.options.retryDelayMs)
        let failure = this.failures.find(f => covers(f, block))
        if (this.job) return 'running'
        if (this.done.some(r => covers(r, block))) return 'done'
        if (failure) return 'waiting'
        if (spec.trigger === 'end' && now - this.lastUpstreamProgress < this.options.endDelayMs) {
            return 'waiting'
        }
        this.start(spec)
        return 'started'
    }

    close(): void {
        this.abort.abort(new Error('ingest is shutting down'))
    }

    private start(spec: RecoveryJobSpec): void {
        let {trigger, from, to} = spec
        let {metrics, log} = this.options
        this.job = {trigger, from, to}
        metrics.job(trigger, 'started')
        metrics.setRunning(true)
        log.warn(
            {trigger, from, to},
            trigger === 'gap'
                ? `fallback: upstream lacks blocks ${from}..${to}, rescuing them from the gateway`
                : `fallback: upstream has delivered nothing new for ${Math.round((this.now() - this.lastUpstreamProgress) / 60_000)} min, rescuing from ${from} from the gateway`
        )
        spec.run(this.abort.signal).then(
            last => {
                if (last != null) this.done.push({from, to: last})
                this.failures = this.failures.filter(f => !covers(f, from))
                metrics.job(trigger, 'succeeded')
                log.info({trigger, from, to, last}, 'fallback: rescue job finished')
            },
            (error: Error) => {
                if (error instanceof RecoveryValidationError) {
                    this.invalid.push({from, to, error})
                    metrics.job(trigger, 'invalid')
                    log.error({err: error, trigger, from, to}, 'fallback: rescued data failed validation, not serving this range')
                } else {
                    this.failures.push({from, to, error, at: this.now()})
                    metrics.job(trigger, 'failed')
                    log.error({err: error, trigger, from, to}, 'fallback: rescue job failed, will retry')
                }
            }
        ).finally(() => {
            this.job = undefined
            metrics.setRunning(false)
        })
    }
}

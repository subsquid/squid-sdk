import {Counter, Gauge, Registry} from 'prom-client'


export type Trigger = 'gap' | 'end'
export type FallbackBlockSource = 'raw' | 'gateway'
export type JobResult = 'started' | 'succeeded' | 'failed' | 'invalid'


export class RecoveryMetrics {
    private blocks: Counter
    private jobs: Counter
    private running: Gauge

    constructor(registry?: Registry) {
        let registers = registry ? [registry] : []
        this.blocks = new Counter({
            name: 'sqd_hl_fallback_blocks_total',
            help: 'Blocks upstream lacked: served from the raw bucket (source="raw") or rescued from the gateway into it (source="gateway")',
            labelNames: ['source'],
            registers
        })
        this.jobs = new Counter({
            name: 'sqd_hl_fallback_jobs_total',
            help: 'Gateway rescue jobs by trigger and result; result="invalid" means the rescued data failed validation and the ingest stopped serving its range',
            labelNames: ['trigger', 'result'],
            registers
        })
        this.running = new Gauge({
            name: 'sqd_hl_fallback_job_running',
            help: '1 while a gateway rescue job runs',
            registers
        })
        // series exist from the start, so alerts on increase() see the first event
        for (let source of ['raw', 'gateway']) this.blocks.inc({source}, 0)
        for (let trigger of ['gap', 'end']) {
            for (let result of ['started', 'succeeded', 'failed', 'invalid']) this.jobs.inc({trigger, result}, 0)
        }
        this.running.set(0)
    }

    addBlocks(source: FallbackBlockSource, count: number): void {
        this.blocks.inc({source}, count)
    }

    job(trigger: Trigger, result: JobResult): void {
        this.jobs.inc({trigger, result})
    }

    setRunning(running: boolean): void {
        this.running.set(running ? 1 : 0)
    }
}

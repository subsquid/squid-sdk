import {SourceErrorInfo} from './diagnostics'
import {Health, ResolvedPolicy} from './policy'

/** A source's health, with why it is unhealthy: a cause exists only on an unhealthy source. */
export type HealthStatus =
    | {health: 'unhealthy'; cause?: SourceErrorInfo}
    | {health: 'healthy' | 'unknown'; cause?: undefined}

/**
 * Per-source trinary health state machine. Pure and timer-free — the driver feeds it
 * signals (`onFailure`, `onDelivered`, liveness/capability probe results) and reads `state`;
 * cooldown expiry is resolved lazily against the injected clock on each `state` read.
 *
 * Transitions:
 *  - any → `unhealthy` on a stream error, `K` consecutive liveness fails, or a capability fail.
 *  - `unhealthy` → `unknown` once `cooldownMs` elapses (re-probing resumes).
 *  - `unknown` → `healthy` when capability is confirmed AND `M` consecutive liveness passes.
 *
 * Sources without a capability probe treat capability as always-confirmed, so liveness alone
 * can promote them. For a source *with* a probe, capability is dropped whenever it goes
 * unhealthy, so it can never return to `healthy` until a fresh probe succeeds — liveness alone
 * cannot resurrect a node that keeps failing the real query (the churn loop).
 */
export class SourceHealth {
    #state: Health = 'unknown'
    #livenessPass = 0
    #livenessFail = 0
    #hasCapabilityProbe: boolean
    #capabilityOk: boolean
    #cooldownUntil = 0
    #cause: SourceErrorInfo | undefined

    constructor(
        private policy: ResolvedPolicy,
        hasCapabilityProbe: boolean,
    ) {
        this.#hasCapabilityProbe = hasCapabilityProbe
        this.#capabilityOk = !hasCapabilityProbe
    }

    get state(): Health {
        if (this.#state === 'unhealthy' && this.policy.clock() >= this.#cooldownUntil) {
            this.#toUnknown()
        }

        return this.#state
    }

    /**
     * Remaining cooldown in ms (0 when not cooling down).
     * @deprecated Unused by the fallback; to be removed.
     */
    get cooldownRemaining(): number {
        return this.#state === 'unhealthy' ? Math.max(0, this.#cooldownUntil - this.policy.clock()) : 0
    }

    /** True once capability has been confirmed — or always, for a source with no capability probe. */
    get capabilityConfirmed(): boolean {
        return this.#capabilityOk
    }

    /** Why the source is currently unhealthy (`undefined` unless `state === 'unhealthy'`). */
    get cause(): SourceErrorInfo | undefined {
        return this.state === 'unhealthy' ? this.#cause : undefined
    }

    /** {@link state} with {@link cause}, read together. */
    get status(): HealthStatus {
        let health = this.state
        return health === 'unhealthy' ? {health, cause: this.#cause} : {health}
    }

    /**
     * A failure of the source, by the check that found it (`cause.check`):
     * - `stream`: unhealthy at once, and the cooldown restarts even if it already was;
     * - `liveness`: counts toward `livenessFailThreshold` consecutive failures;
     * - `capability`: unhealthy at once.
     *
     * A liveness or capability failure of a source that is unhealthy already changes nothing.
     */
    onFailure(cause: SourceErrorInfo): void {
        switch (cause.check) {
            case 'stream':
                this.#toUnhealthy(cause)
                break
            case 'liveness':
                this.#livenessFailed(cause)
                break
            case 'capability':
                this.#capabilityFailed(cause)
                break
        }
    }

    /** Its capability probe passed: it can serve the query. */
    onCapabilityConfirmed(): void {
        if (this.state === 'unhealthy') return
        this.#capabilityOk = true
        this.#maybeHealthy()
    }

    /** @deprecated Use {@link onFailure} with a `stream` cause. */
    onStreamError(cause?: SourceErrorInfo): void {
        this.#toUnhealthy(cause)
    }

    /**
     * The source delivered a batch: proof of liveness *and* capability, since it just served
     * exactly the configured query (an incapable source throws rather than yields). The capability
     * probe never runs for the active source, so without this a cold-start primary would serve
     * forever yet never leave `unknown` for `healthy`.
     */
    onDelivered(): void {
        if (this.state === 'unhealthy') return
        this.#capabilityOk = true
        this.onLivenessPass()
    }

    onLivenessPass(): void {
        if (this.state === 'unhealthy') return
        this.#livenessFail = 0
        this.#livenessPass++
        this.#maybeHealthy()
    }

    /** @deprecated Use {@link onFailure} with a `liveness` cause. */
    onLivenessFail(cause?: SourceErrorInfo): void {
        this.#livenessFailed(cause)
    }

    /** @deprecated Use {@link onCapabilityConfirmed}, or {@link onFailure} with a `capability` cause. */
    onCapability(ok: boolean, cause?: SourceErrorInfo): void {
        if (ok) this.onCapabilityConfirmed()
        else this.#capabilityFailed(cause)
    }

    #livenessFailed(cause: SourceErrorInfo | undefined): void {
        if (this.state === 'unhealthy') return
        this.#livenessPass = 0
        this.#livenessFail++
        if (this.#livenessFail >= this.policy.livenessFailThreshold) {
            this.#toUnhealthy(cause)
        }
    }

    #capabilityFailed(cause: SourceErrorInfo | undefined): void {
        if (this.state === 'unhealthy') return
        this.#toUnhealthy(cause)
    }

    #maybeHealthy(): void {
        if (this.#capabilityOk && this.#livenessPass >= this.policy.livenessRecoverThreshold) {
            this.#state = 'healthy'
            this.#cause = undefined
        }
    }

    #toUnhealthy(cause?: SourceErrorInfo): void {
        this.#state = 'unhealthy'
        this.#cooldownUntil = this.policy.clock() + this.policy.cooldownMs
        this.#livenessPass = 0
        this.#livenessFail = 0
        this.#cause = cause
        // A probed source must re-prove it can serve the query before it can recover; otherwise a
        // node that stays reachable but keeps failing the real query would flap back to healthy on
        // liveness alone, get re-promoted, fail again — the churn loop.
        this.#capabilityOk = !this.#hasCapabilityProbe
    }

    #toUnknown(): void {
        this.#state = 'unknown'
        this.#livenessPass = 0
        this.#livenessFail = 0
        this.#cause = undefined
    }
}

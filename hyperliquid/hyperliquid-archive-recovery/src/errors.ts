/**
 * Rescued data disagrees with upstream or with itself. Not retried: the ingest stops serving
 * the range until a person looks (the data needs a record either way).
 */
export class RecoveryValidationError extends Error {
    get name(): string {
        return 'RecoveryValidationError'
    }
}

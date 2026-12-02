import type {Logger} from '@subsquid/logger'
import type {Fs} from '@subsquid/util-internal-fs'
import {RecoveryValidationError} from './errors'
import {sha256} from './lines'


export interface StoredObject {
    path: string
    bytes: number
    sha256: string
}


/**
 * Writes rescued files into our raw bucket and proves each one is there: the object is read
 * back and must hash to what was uploaded. Every upload is logged with its size and SHA-256,
 * which is what a record of the rescue needs.
 */
export class PatchStore {
    constructor(private fs: Fs, private log: Logger) {}

    async exists(path: string): Promise<boolean> {
        let slash = path.lastIndexOf('/')
        let dir = slash < 0 ? [] : [path.slice(0, slash)]
        let name = path.slice(slash + 1)
        let files = await this.fs.ls(...dir)
        return files.includes(name)
    }

    read(path: string): Promise<Uint8Array> {
        return this.fs.readFile(path)
    }

    /**
     * @param previous what the object held before, when this upload replaces it: restored if the
     * upload does not read back intact
     */
    async put(path: string, content: Buffer, previous?: Uint8Array): Promise<StoredObject> {
        let digest = sha256(content)
        // an object that was not proven intact must not be served or merged into later
        let undo = async () => {
            let restore = previous ? this.fs.write(path, Buffer.from(previous)) : this.fs.delete(path)
            await restore.catch(err => {
                this.log.error({err, path: this.fs.abs(path)}, 'fallback: could not remove an unverified upload')
            })
        }
        let backDigest: string
        try {
            await this.fs.write(path, content)
            backDigest = sha256(await this.fs.readFile(path))
        } catch (err) {
            // the upload may have landed without its read-back: the job fails and retries
            await undo()
            throw err
        }
        if (backDigest !== digest) {
            await undo()
            throw new RecoveryValidationError(
                `read-back of ${this.fs.abs(path)} hashes to ${backDigest}, uploaded ${digest}`
            )
        }
        let stored = {path: this.fs.abs(path), bytes: content.length, sha256: digest}
        this.log.info(stored, 'fallback: stored rescued file')
        return stored
    }
}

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

    async put(path: string, content: Buffer): Promise<StoredObject> {
        let digest = sha256(content)
        await this.fs.write(path, content)
        let back = await this.fs.readFile(path)
        let backDigest = sha256(back)
        if (backDigest !== digest) {
            // a corrupt object must not be served or merged into later
            await this.fs.delete(path).catch(err => {
                this.log.error({err, path: this.fs.abs(path)}, 'fallback: could not delete a corrupt upload')
            })
            throw new RecoveryValidationError(
                `read-back of ${this.fs.abs(path)} hashes to ${backDigest}, uploaded ${digest}`
            )
        }
        let stored = {path: this.fs.abs(path), bytes: content.length, sha256: digest}
        this.log.info(stored, 'fallback: stored rescued file')
        return stored
    }
}

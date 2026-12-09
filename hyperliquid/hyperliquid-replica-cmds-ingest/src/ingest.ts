import {S3Client} from '@aws-sdk/client-s3'
import {
    BlockRange,
    RawGateway,
    parseBlockRange,
    parseFallbackMode,
    PatchStore,
    Recovery,
    RecoveryMetrics
} from '@subsquid/hyperliquid-archive-recovery'
import {addErrorContext, assertNotNull} from '@subsquid/util-internal'
import {Command, FileOrUrl, Ingest, IngestOptions, positiveInt, Range, Url} from '@subsquid/util-internal-ingest-cli'
import {toJSON} from '@subsquid/util-internal-json'
import {def} from '@subsquid/util-internal'
import {createS3Client, S3ClientTimeouts, S3Fs} from '@subsquid/util-internal-fs'
import {mapRawBlock, Block} from '@subsquid/hyperliquid-replica-cmds-normalization'
import {HyperliquidArchive} from './archive'
import {ParallelDownloader} from './download'
import {FallbackArchive, FallbackMode, ReplicaRescue} from './fallback'


interface HyperliquidIngestOptions extends IngestOptions {
    hlArchive: string
    downloadConcurrency: number
    fallback: FallbackMode
    fallbackBucket?: string
    gateway?: string
    fallbackDelay: number
    fallbackOverlap: number
    skipBlocks: BlockRange[]
}


const PART_SIZE = 16 * 1024 * 1024


export class HyperliquidIngest extends Ingest<HyperliquidIngestOptions> {
    protected getLoggingNamespace(): string {
        return 'sqd:hyperliquid-ingest'
    }

    protected getSocketTimeout() {
        return 600_000
    }

    protected setUpProgram(program: Command) {
        program.description('Data ingestion tool for Hyperliquid')
            .requiredOption('--hl-archive <url>', 'Hyperliquid archive url', FileOrUrl(['s3:']))
            .option('--download-concurrency <n>', 'byte ranges of one archive file fetched at once', positiveInt, 8)
            .option(
                '--fallback <mode>',
                'what to do with blocks upstream lacks: off (fail on a gap), ' +
                'persist (also rescue them from the gateway into --fallback-bucket), ' +
                'serve (also serve them from --fallback-bucket)',
                parseFallbackMode,
                'off'
            )
            .option(
                '--fallback-bucket <url>',
                'our raw bucket in upstream layout (the folder that holds the session folders); ' +
                'credentials from RAW_S3_ENDPOINT, RAW_S3_ACCESS_KEY_ID, RAW_S3_SECRET_ACCESS_KEY, RAW_S3_REGION',
                FileOrUrl(['s3:'])
            )
            .option('--gateway <url>', 'hyperliquid-gateway-proxy JSON-RPC WebSocket url', Url(['ws:', 'wss:']))
            .option(
                '--fallback-delay <minutes>',
                'rescue a missing next file only after upstream delivered nothing new for this long',
                positiveInt,
                120
            )
            .option('--fallback-overlap <blocks>', 'blocks compared with upstream on each side of a hole', positiveInt, 10)
            .option(
                '--skip-blocks <from-to>',
                'a block range lost for good (no source has it): a gap inside it is passed over ' +
                'instead of failing requests; repeatable',
                (value: string, prev: BlockRange[]) => [...prev, parseBlockRange(value)],
                []
            )
    }

    @def
    protected hlArchive(): FallbackArchive {
        let options = this.options()
        let log = this.log().child('archive')
        let client = upstreamS3Client()
        let fs = new S3Fs({
            root: this.options().hlArchive.slice('s3://'.length),
            client,
            requestPayer: 'requester'
        })
        let downloader = new ParallelDownloader({
            client,
            requestPayer: 'requester',
            concurrency: this.options().downloadConcurrency,
            partSize: PART_SIZE,
            partTimeoutMs: 120_000,
            partAttempts: 5,
            log
        })
        let readStream = (path: string) => {
            let [bucket, ...key] = fs.abs(path).slice('s3://'.length).split('/')
            return downloader.readStream(bucket, key.join('/'))
        }
        let upstream = new HyperliquidArchive(fs, log, readStream)
        let skip = options.skipBlocks
        if (skip.length > 0) {
            log.warn({skip}, 'block ranges declared lost are passed over')
        }
        if (options.fallback === 'off') {
            return new FallbackArchive({upstream, mode: 'off', skip, log})
        }

        let fallbackLog = this.log().child('fallback')
        let rawFs = new S3Fs({
            root: assertNotNull(options.fallbackBucket, '--fallback-bucket is required').slice('s3://'.length),
            client: rawS3Client()
        })
        let raw = new HyperliquidArchive(rawFs, fallbackLog.child('raw'))
        let metrics = new RecoveryMetrics(this.prometheus().registry)
        let recovery = new Recovery({
            endDelayMs: options.fallbackDelay * 60_000,
            retryDelayMs: 5 * 60_000,
            metrics,
            log: fallbackLog
        })
        let gateway = new RawGateway({
            url: assertNotNull(options.gateway, '--gateway is required'),
            subscribe: 'gateway_blockReplicaCmdsSubscribe',
            notification: 'gateway_blockReplicaCmdsNotification',
            unsubscribe: 'gateway_blockReplicaCmdsUnsubscribe',
            blockNumber: result => result.height,
            log: fallbackLog.child('gateway')
        })
        let archive: FallbackArchive
        let rescue = new ReplicaRescue({
            upstream,
            raw,
            store: new PatchStore(rawFs, fallbackLog.child('store')),
            gateway,
            overlap: options.fallbackOverlap,
            known: (from, to) => archive.readKnown(from, to),
            metrics,
            log: fallbackLog
        })
        archive = new FallbackArchive({upstream, raw, rescue, recovery, metrics, mode: options.fallback, skip, log})
        return archive
    }

    protected async *getBlocks(range: Range): AsyncIterable<object[]> {
        for await (let blocks of this.hlArchive().getRawBlocks(range)) {
            yield blocks.map(raw => {
                try {
                    let block = mapRawBlock(raw)
                    return toJSON(block)
                } catch(err: any) {
                    throw addErrorContext(err, {
                        blockHeight: raw.height
                    })
                }
            })
        }
    }

    protected getBlockTimestamp(block: Block): number {
        return Math.floor(block.header.timestamp / 1000)
    }

    protected getBlockHeight(block: Block): number {
        return block.header.height
    }
}


/**
 * The upstream archive's client; every network wait is bounded (see `createS3Client`)
 */
export function upstreamS3Client(timeouts?: S3ClientTimeouts): S3Client {
    return createS3Client({endpoint: process.env.AWS_S3_ENDPOINT}, timeouts)
}


/**
 * The raw bucket is ours (R2) while upstream is AWS: separate credentials, so both are usable at once
 */
export function rawS3Client(timeouts?: S3ClientTimeouts): S3Client {
    let accessKeyId = process.env.RAW_S3_ACCESS_KEY_ID
    let secretAccessKey = process.env.RAW_S3_SECRET_ACCESS_KEY
    return createS3Client({
        endpoint: process.env.RAW_S3_ENDPOINT,
        region: process.env.RAW_S3_REGION ?? 'auto',
        credentials: accessKeyId && secretAccessKey ? {accessKeyId, secretAccessKey} : undefined
    }, timeouts)
}

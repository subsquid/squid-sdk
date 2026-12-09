import {S3Client} from '@aws-sdk/client-s3'
import {
    RawGateway,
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
import {mapRawBlock, Block} from '@subsquid/hyperliquid-fills-normalization'
import {HyperliquidArchive} from './archive'
import {FallbackArchive, FallbackMode, FillsRescue} from './fallback'


interface HyperliquidIngestOptions extends IngestOptions {
    hlArchive: string
    fallback: FallbackMode
    fallbackBucket?: string
    gateway?: string
    fallbackDelay: number
    fallbackOverlap: number
}


export class HyperliquidIngest extends Ingest<HyperliquidIngestOptions> {
    protected getLoggingNamespace(): string {
        return 'sqd:hyperliquid-ingest'
    }

    // A cold start binary-searches the hourly files for the resume block, reading one
    // file per step; that takes minutes, longer than the 120 s default, and the writer
    // exits if its first request fails, so the pod would crash-loop.
    protected getSocketTimeout() {
        return 600_000
    }

    protected setUpProgram(program: Command) {
        program.description('Data ingestion tool for Hyperliquid')
            .requiredOption('--hl-archive <url>', 'Hyperliquid archive url', FileOrUrl(['s3:']))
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
                'our raw bucket in upstream layout (the folder that holds hourly/); ' +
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
    }

    @def
    protected hlArchive(): FallbackArchive {
        let options = this.options()
        let log = this.log().child('archive')
        let client = upstreamS3Client()
        let fs = new S3Fs({
            root: options.hlArchive.slice('s3://'.length),
            client,
            requestPayer: 'requester'
        })
        let upstream = new HyperliquidArchive(fs, log)
        if (options.fallback === 'off') {
            return new FallbackArchive({upstream, mode: 'off', log})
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
            subscribe: 'gateway_blockFillsSubscribe',
            notification: 'gateway_blockFillsNotification',
            unsubscribe: 'gateway_blockFillsUnsubscribe',
            blockNumber: result => result.block_number,
            log: fallbackLog.child('gateway')
        })
        let archive: FallbackArchive
        let rescue = new FillsRescue({
            upstream,
            raw,
            store: new PatchStore(rawFs.cd('hourly'), fallbackLog.child('store')),
            gateway,
            overlap: options.fallbackOverlap,
            known: (from, to) => archive.readKnown(from, to),
            metrics,
            log: fallbackLog
        })
        archive = new FallbackArchive({upstream, raw, rescue, recovery, metrics, mode: options.fallback, log})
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
                        blockHeight: raw.block_number
                    })
                }
            })
        }
    }

    protected getBlockTimestamp(block: Block): number {
        return Math.floor(block.header.timestamp / 1000)
    }

    protected getBlockHeight(block: Block): number {
        return block.header.number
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

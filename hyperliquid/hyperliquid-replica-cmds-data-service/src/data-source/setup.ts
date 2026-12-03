import {Block as RawBlock, ReplicaBlock} from '@subsquid/hyperliquid-replica-cmds-data'
import {GatewayStream} from '@subsquid/hyperliquid-gateway-client'
import {createLogger} from '@subsquid/logger'
import {RpcClient} from '@subsquid/rpc-client'
import {DataSource} from '@subsquid/util-internal-data-source'
import {Block} from '@subsquid/util-internal-data-service'
import {assertValidity, NAT, object} from '@subsquid/util-internal-validation'
import {HyperliquidGatewayDataSource} from './data-source'
import {Mapping} from './mapping'


const log = createLogger('sqd:hyperliquid-data-service/data-source')


const Height = object({
    height: NAT,
})


export interface DataSourceOptions {
    gatewayProxy: string
    gatewayBlockQueueSize?: number
    gatewaySubscriptionTimeout?: number
}


export function createGatewayStream(client: RpcClient, options: Omit<DataSourceOptions, 'gatewayProxy'>): GatewayStream<RawBlock> {
    return new GatewayStream<RawBlock>({
        client,
        subscribe: 'gateway_blockReplicaCmdsSubscribe',
        notification: 'gateway_blockReplicaCmdsNotification',
        unsubscribe: 'gateway_blockReplicaCmdsUnsubscribe',
        parse: result => {
            assertValidity(ReplicaBlock, result)
            assertValidity(Height, result)
            let {height, ...block} = result
            return {height, block}
        },
        blockNumber: block => block.height,
        blockBufferSize: options.gatewayBlockQueueSize,
        subscriptionTimeout: options.gatewaySubscriptionTimeout,
        log: createLogger('sqd:hyperliquid-data-service:gateway')
    })
}


export function createDataSource(options: DataSourceOptions): DataSource<Block> {
    let rpc = new RpcClient({
        url: options.gatewayProxy,
        requestTimeout: 10_000,
        retryAttempts: 5,
        log
    })
    let dataSource = new HyperliquidGatewayDataSource(rpc, createGatewayStream(rpc, options))
    return new Mapping(dataSource)
}

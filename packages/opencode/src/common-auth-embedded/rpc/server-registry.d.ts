import type { RpcServerHandle } from './rpc-server.js';
export interface RpcServerAdoption {
    server: RpcServerHandle;
    release: () => Promise<void>;
}
export interface RpcServerAdoptionOptions {
    shouldAdopt?: (atEnqueue: RpcServerHandle | undefined, atExecution: RpcServerHandle | undefined) => boolean;
}
/**
 * Serializes same-directory replacement. Release checks the adopted server
 * identity so an older holder cannot stop or remove its successor.
 * Distinct project directories remain independent.
 *
 * `shouldAdopt` runs synchronously at the start of this call's queue turn,
 * before stopping the current server. It receives the handles at enqueue
 * time and at execution time (either may be undefined). Returning false
 * resolves the call to undefined without touching the current server or
 * its port file and without calling `create`. Plugins retrying an earlier
 * adoption can compare the handles by identity to avoid stopping a successor
 * that was published while the retry waited. Without a guard, replacement
 * always proceeds.
 */
export declare function adoptRpcServer(registryKey: string, rpcDir: string, create: () => Promise<RpcServerHandle>, options: RpcServerAdoptionOptions | undefined): Promise<RpcServerAdoption | undefined>;
export declare function adoptRpcServer(registryKey: string, rpcDir: string, create: () => Promise<RpcServerHandle>): Promise<RpcServerAdoption>;

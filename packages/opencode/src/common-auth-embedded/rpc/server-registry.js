export async function adoptRpcServer(registryKey, rpcDir, create, options) {
    const globals = globalThis;
    const key = Symbol.for(registryKey);
    const registry = globals[key] ?? { servers: new Map(), pending: new Map() };
    globals[key] = registry;
    const { servers, pending } = registry;
    const shouldAdopt = options?.shouldAdopt;
    const atEnqueue = servers.get(rpcDir);
    const predecessor = pending.get(rpcDir) ?? Promise.resolve();
    let skipped = false;
    let server;
    const start = predecessor
        .catch(() => { })
        .then(async () => {
        const previous = servers.get(rpcDir);
        if (shouldAdopt?.(atEnqueue, previous) === false) {
            skipped = true;
            return;
        }
        if (previous) {
            await previous.stop();
            if (servers.get(rpcDir) === previous)
                servers.delete(rpcDir);
        }
        server = await create();
        servers.set(rpcDir, server);
    });
    pending.set(rpcDir, start);
    try {
        await start;
    }
    finally {
        if (pending.get(rpcDir) === start)
            pending.delete(rpcDir);
    }
    if (skipped)
        return undefined;
    const adoptedServer = server;
    if (!adoptedServer)
        throw new Error('RPC server failed to start');
    return {
        server: adoptedServer,
        release: async () => {
            if (servers.get(rpcDir) !== adoptedServer)
                return;
            await adoptedServer.stop();
            if (servers.get(rpcDir) === adoptedServer)
                servers.delete(rpcDir);
        },
    };
}

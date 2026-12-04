import { recordQuota } from './attribution.js';
import { updatePoolLimitsNamespace, } from './limits-namespace.js';
import { initializePool, readPool, } from './mutate.js';
import { updateProviderStateRow, } from './provider-state.js';
import { publication, publishRoster, } from './publication.js';
import { PullScheduler } from './pull.js';
import { PoolQuotaWriter } from './quota-writer.js';
import { refreshRow, } from './refresh.js';
import { POOL_LOCK_DEFAULTS, } from './refresh-lock.js';
import { addRow, disableRow, enableRow, recordRowIdentity, removeRow, reorderRows, replaceRow, restampRowIdentity, rotateRow, } from './rows.js';
import { POOL_SCHEMA_VERSION, } from './schema.js';
import { readPoolSettings, updatePoolSettings, } from './settings.js';
/**
 * Process-wide memory per config file: ids whose per-row entry a library
 * write dropped (not reused in this process), and the latest credential
 * epoch a load-time pull fired for on each row.
 */
const processMemory = new Map();
function memoryFor(configPath) {
    let memory = processMemory.get(configPath);
    if (!memory) {
        memory = { removedIds: new Set(), firedAtLoad: new Map() };
        processMemory.set(configPath, memory);
    }
    return memory;
}
function toLoad(result) {
    if (result.status === 'ready')
        return {
            status: 'ready',
            schemaVersion: POOL_SCHEMA_VERSION,
            rows: result.rows,
        };
    if (result.status === 'pending-migration')
        return {
            status: 'pending-migration',
            roster: Array.isArray(result.config.accounts)
                ? result.config.accounts
                : [],
        };
    return result;
}
export function openPoolStore(options) {
    const memory = memoryFor(options.configPath);
    const lockDefaults = {
        ...POOL_LOCK_DEFAULTS,
        ...options.lockOptions,
    };
    const ctx = {
        provider: options.provider,
        configPath: options.configPath,
        statePath: options.statePath,
        codec: options.quota,
        ...(options.providerState ? { providerState: options.providerState } : {}),
        ...(options.sameAccount ? { sameAccount: options.sameAccount } : {}),
        now: options.now ?? Date.now,
        storeLocks: options.storeLocks ?? [
            { name: 'save', path: options.configPath },
            { name: 'save', path: options.statePath },
        ],
        lockDefaults,
        lockEnv: {
            ...(options.onLockEvent ? { onLockEvent: options.onLockEvent } : {}),
            ...(options.onLockStep ? { onLockStep: options.onLockStep } : {}),
            ...(options.onRenewalTimer
                ? { onRenewalTimer: options.onRenewalTimer }
                : {}),
        },
        removedIds: memory.removedIds,
        requireCredentialStamps: options.requireCredentialStamps === true,
        requireRemovedFingerprint: options.requireRemovedFingerprint === true,
        ...(options.logger ? { logger: options.logger } : {}),
        ...(options.onStep ? { onStep: options.onStep } : {}),
        ...(options.hold ? { hold: options.hold } : {}),
    };
    const pulls = new PullScheduler(() => rt, options.pull, options.onPullFailure, memory.firedAtLoad, options.logger);
    const rt = {
        ctx,
        providerLock: options.providerLock ?? {
            name: `provider-${encodeURIComponent(options.provider)}`,
            path: options.statePath,
        },
        rowLockOptions: options.rowLockOptions ?? {},
        firePull: (id, reason) => pulls.fire(id, reason),
    };
    const quotaWriter = options.coalesceQuota
        ? new PoolQuotaWriter(rt, options.quotaDrainTimeoutMs, options.quotaCommitTimer)
        : undefined;
    const record = (id, attribution, observation) => quotaWriter
        ? quotaWriter.record(id, attribution, observation)
        : recordQuota(rt, id, attribution, observation);
    rt.publishQuota = record;
    const overlay = (result) => {
        if (result.status === 'ready' && quotaWriter)
            return { ...result, rows: quotaWriter.overlay(result.rows) };
        return result;
    };
    return {
        async load() {
            const result = overlay(await readPool(ctx));
            if (result.status === 'ready') {
                // A torn row is no candidate, but its pull is fired too: the pull
                // completes the row on disk before reading it, so an interrupted
                // replace of an OAuth row heals at the next load.
                for (const row of result.rows)
                    if ((row.candidate || (row.torn && row.enabled)) &&
                        row.type === 'oauth' &&
                        row.needsFirstReading)
                        pulls.fireAtLoad(row.id, row.credentialEpoch ?? 1);
            }
            return toLoad(result);
        },
        async read() {
            return toLoad(overlay(await readPool(ctx)));
        },
        async initialize(input = {}) {
            return { status: await initializePool(ctx, input.dropKeys ?? []) };
        },
        add: (input, callOptions) => addRow(rt, input, callOptions),
        publishRoster: (plan, callOptions) => publishRoster(rt, plan, callOptions),
        publication: (operationId) => publication(rt, operationId),
        replace: (id, credential, input, callOptions) => replaceRow(rt, id, credential, input, callOptions),
        rotate: (id, credential, input, callOptions) => rotateRow(rt, id, credential, input, callOptions),
        updateProviderState: (id, fence, mutator, callOptions) => updateProviderStateRow(rt, id, fence, mutator, callOptions),
        disable: (id, reason, callOptions) => disableRow(rt, id, reason, callOptions),
        enable: (id, callOptions) => enableRow(rt, id, callOptions),
        remove: (id, callOptions) => removeRow(rt, id, callOptions),
        reorder: (ids, callOptions) => reorderRows(rt, ids, callOptions),
        readSettings: () => readPoolSettings(rt),
        updateSettings: (mutator, callOptions) => updatePoolSettings(rt, mutator, callOptions),
        updateLimitsNamespace: (mutator, options) => updatePoolLimitsNamespace(rt, mutator, options),
        recordIdentity: (id, identity, attribution, callOptions) => recordRowIdentity(rt, id, identity, attribution, callOptions),
        restampIdentity: (id, change, attribution, callOptions) => restampRowIdentity(rt, id, change, attribution, callOptions),
        refresh: (id, provider, callOptions) => refreshRow(rt, id, provider, callOptions),
        recordQuota: record,
        close: () => quotaWriter?.close() ?? Promise.resolve(),
        dispose: () => quotaWriter?.close() ?? Promise.resolve(),
        requestReading: (id) => pulls.fire(id, 'admission'),
        pullsSettled: () => pulls.settled(),
    };
}

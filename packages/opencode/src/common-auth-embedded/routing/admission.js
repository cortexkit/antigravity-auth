// Admission: which candidate rows may be dispatched for one request.
//
// Pure: the caller passes the candidate rows with their quota maps, the
// request's scope, the window labels that scope requires, and the rate-limit
// marks and refresh backoff it holds. Nothing is read or written here.
//
// A marked or backed-off row is excluded before the gates. Stage 1 then
// judges each remaining row alone, in gate order:
//   1. an API-key row is admitted without consulting quota (a provider that
//      offers paid rows only after its OAuth rows are spent leaves them out
//      of `rows` until then);
//   2. an OAuth row whose projection resolves no entry for the scope needs a
//      first reading: refused, pull requested;
//   3. a required label with no entry is unknown: refused, pull requested;
//   4. a full-window reading without a valid future reset leaves the window
//      unknown: refused unless `liftedWindows` lists it, which a caller does
//      for the first dispatch after a reset wait; either way, pull requested;
//   5. a full-window reading with a future reset refuses a row with usable
//      prepaid credits or a recorded spending cap, to protect paid usage.
// Gates 4 and 5 look at every projected limit, not only the required labels.
// Stage 2 judges the credit budget across the stage-1 survivors: a row whose
// budget is known spent (reached, with a parsable future reset) is refused
// unless every survivor's budget is spent, in which case all of them stay
// admitted as the last path. Every missing, malformed or passed budget reset
// fails open. Stage-1 refusals have no last-path exception.
import { ALL_SCOPE, DEFAULT_REQUIRED_LABELS, } from '../quota/map.js';
import { budgetExhaustedResetAt, futureResetAt, hasPrepaidBilling, projectQuota, readsExhausted, } from '../quota/projection.js';
/** The exclusion that applies to `id` at `now`, if any. */
export function exclusionFor(id, inputs, now) {
    const markedUntil = inputs.rateLimitMarks?.get(id);
    if (markedUntil !== undefined && now < markedUntil) {
        return { id, reason: 'rate-limited', until: markedUntil };
    }
    const backoffUntil = inputs.refreshBackoff?.get(id);
    if (backoffUntil !== undefined && now < backoffUntil) {
        return { id, reason: 'refresh-backoff', until: backoffUntil };
    }
    return undefined;
}
function judgeStageOne(id, projection, requiredLabels, now, liftedWindows) {
    if (projection.limits.length === 0) {
        return {
            id,
            stage: 1,
            gate: 2,
            reason: 'needs-first-reading',
            pullRequested: true,
        };
    }
    for (const label of requiredLabels) {
        if (!projection.limits.some((limit) => limit.label === label)) {
            return {
                id,
                stage: 1,
                gate: 3,
                reason: 'unknown-window',
                window: { scope: projection.scope, label },
                pullRequested: true,
            };
        }
    }
    const fullWindows = projection.limits.filter(readsExhausted);
    // Keep the unknown-reset refusal even without prepaid credits: a full
    // reading with a missing or passed reset does not tell us when the window
    // renews. A pull is needed; percent alone cannot establish that the account
    // can serve in the current window.
    for (const limit of fullWindows) {
        if (futureResetAt(limit, now) === undefined &&
            !liftedWindows.some((window) => window.scope === limit.scope && window.label === limit.label)) {
            return {
                id,
                stage: 1,
                gate: 4,
                reason: 'unknown-reset',
                window: { scope: limit.scope, label: limit.label },
                pullRequested: true,
            };
        }
    }
    if (!hasPrepaidBilling(projection))
        return undefined;
    for (const limit of fullWindows) {
        const resetAtMs = futureResetAt(limit, now);
        if (resetAtMs !== undefined && typeof limit.resetsAt === 'string') {
            return {
                id,
                stage: 1,
                gate: 5,
                reason: 'exhausted',
                window: { scope: limit.scope, label: limit.label },
                resetsAt: limit.resetsAt,
                resetAtMs,
            };
        }
    }
    return undefined;
}
/** Runs both admission stages over `input.rows`. */
export function admit(input) {
    return admitForRouting(input);
}
export function admitForRouting(input, killswitch) {
    const scope = input.scope ?? ALL_SCOPE;
    const requiredLabels = input.requiredLabels ?? DEFAULT_REQUIRED_LABELS;
    const excluded = [];
    const refused = [];
    const survivors = [];
    const needsPull = new Set();
    for (const row of input.rows) {
        const exclusion = exclusionFor(row.id, input, input.now);
        if (exclusion) {
            excluded.push(exclusion);
            continue;
        }
        if (row.kind === 'api-key') {
            survivors.push({ id: row.id, kind: row.kind });
            continue;
        }
        const projection = projectQuota(row.quota, scope);
        const lifted = input.liftedWindows?.get(row.id) ?? [];
        if (projection.limits.some((limit) => readsExhausted(limit) &&
            futureResetAt(limit, input.now) === undefined &&
            lifted.some((window) => window.scope === limit.scope && window.label === limit.label)))
            needsPull.add(row.id);
        const refusal = judgeStageOne(row.id, projection, requiredLabels, input.now, lifted);
        if (refusal) {
            refused.push(refusal);
            continue;
        }
        survivors.push({ id: row.id, kind: row.kind, projection });
    }
    const spent = new Map(survivors.flatMap((row) => {
        const reset = budgetExhaustedResetAt(row.projection, input.now);
        return reset ? [[row.id, reset]] : [];
    }));
    // Keep quota diagnostics and refresh pulls for every row, but a row the
    // killswitch ruled out cannot take traffic from a spent-budget row.
    const serving = survivors.filter((row) => killswitch?.get(row.id) !== false);
    const lastPath = serving.length > 0 && serving.every((row) => spent.has(row.id));
    const admitted = [];
    for (const row of survivors) {
        const reset = spent.get(row.id);
        if (reset === undefined) {
            admitted.push(row);
        }
        else if (lastPath && killswitch?.get(row.id) !== false) {
            admitted.push({ ...row, lastPath: true });
        }
        else {
            refused.push({ id: row.id, stage: 2, reason: 'budget-spent', ...reset });
        }
    }
    const order = new Map(input.rows.map((row, index) => [row.id, index]));
    const byInput = (left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0);
    refused.sort(byInput);
    for (const refusal of refused)
        if ('pullRequested' in refusal)
            needsPull.add(refusal.id);
    const pulls = input.rows
        .filter((row) => needsPull.has(row.id))
        .map((row) => row.id);
    for (const id of pulls)
        input.requestPull?.(id);
    return { admitted, refused, excluded, pulls };
}

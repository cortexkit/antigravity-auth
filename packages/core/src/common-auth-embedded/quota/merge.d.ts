import { type QuotaCounter, type QuotaCredits, type QuotaMap } from './map.js';
/** Clock-skew allowance shared by Insula reads and stored quota merges. */
export declare const MAX_QUOTA_FUTURE_MS = 30000;
export interface ObservedReading {
    /** Defaults to `all`. */
    scope?: string;
    label: string;
    usedPercent: number;
    resetsAt?: string;
    windowMinutes?: number;
}
export interface ObservedPair {
    /** Defaults to `all`. */
    scope?: string;
    label: string;
}
export type ObservedBudget = {
    kind: 'reading';
    reached: boolean;
    remainingPercent?: number;
    usedPercent?: number;
    resetsAt?: string;
    limit?: number;
    used?: number;
    remaining?: number;
    unit?: string;
} | {
    kind: 'cleared';
};
export interface QuotaObservation {
    checkedAt: number;
    readings?: ObservedReading[];
    /** Pairs reported on with authority besides the ones carrying a reading. */
    coverage?: ObservedPair[];
    /** Absent means the observation says nothing about the budget. */
    budget?: ObservedBudget;
    /** Each named count uses its own time, independently of limits and budget. */
    counters?: Record<string, QuotaCounter>;
    /**
     * Prepaid credits, judged by their own time independently of limits, budget
     * and counters. Absent means the observation says nothing about credits.
     */
    credits?: QuotaCredits;
}
/** Thrown by `mergeQuotaObservation` when either argument is malformed. */
export declare class QuotaCodecError extends TypeError {
    constructor(message: string);
}
/** True when `value` is a well-formed observation; a pair read twice is not. */
export declare function isQuotaObservation(value: unknown): value is QuotaObservation;
/**
 * Applies `observation` to `stored` (undefined for a row with no map yet) and
 * returns the new map without modifying either argument. Pass the writer's
 * current time in milliseconds as `now` to recover from future-dated readings.
 * With no `now`, only the newer-or-equal rule applies. Throws
 * `QuotaCodecError` when either argument is malformed, so a store refuses the
 * write rather than persisting a map it could not read back.
 */
export declare function mergeQuotaObservation(stored: unknown, observation: unknown, now?: number): QuotaMap;

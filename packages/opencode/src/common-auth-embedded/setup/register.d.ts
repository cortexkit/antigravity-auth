import { SetupProcessGuard } from './process-guard.js';
import type { OpenCodeGeneration, SetupIO, SetupPlugin } from './types.js';
export interface PlannedWrite {
    path: string;
    content: string;
    changed: boolean;
    existingLocalEntries?: string[];
    existingNpmEntries?: string[];
}
/** Edit only array entries so unrelated JSONC text, including comments, survives. */
export declare function updatePluginConfig(text: string, key: 'plugin' | 'plugins', pkg: string, version: string): string;
/** A plan reflects the files when read; if you do other work first, plan again just before writing. */
export declare function planOpenCodeRegistration(plugin: SetupPlugin, generation: OpenCodeGeneration, io?: SetupIO): PlannedWrite[];
/** Replan once if a config changes before publication. A write not produced by the planner replaces the file as given. */
export declare function registerOpenCode(writes: readonly PlannedWrite[], beforeWrite?: (() => Promise<void>) | SetupProcessGuard): Promise<void>;
export declare function publishOpenCodeRegistration(writes: readonly PlannedWrite[], guard?: Pick<SetupProcessGuard, 'check' | 'step'>): Promise<void>;
export declare function registerPi(plugin: SetupPlugin, executable: string, io?: SetupIO): Promise<void>;

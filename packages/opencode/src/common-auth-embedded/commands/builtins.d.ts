import type { AddInput, PoolLockSpec, PoolRow, PoolSettings, PoolStore, RemoveOptions, SettingsMutator } from '../store/index.js';
import type { CommandInvocation, KnobValues, MenuChoice, MenuKnob } from './model.js';
import { type ResolvedSection } from './seam.js';
/**
 * What a plugin's login hands back. `ready` adds the account now. `pending`
 * means the user must finish somewhere else (a browser, a device code):
 * `message` tells them how, and the account is added when `completion`
 * settles, with the result sent to the invocation that started it.
 */
export type LoginOutcome = {
    status: 'ready';
    account: AddInput;
} | {
    status: 'pending';
    message: string;
    /** Resolves with the account to add, or undefined when the user gave up. */
    completion: Promise<AddInput | undefined>;
} | {
    status: 'cancelled';
    message?: string;
};
export interface AccountsSectionOptions {
    /** What to show as an account's identity; defaults to its recorded identity. */
    describeIdentity?(row: PoolRow): string | undefined;
    /** The plugin's login; without it the section offers no add action. */
    login?: {
        label?: string;
        knobs?: MenuKnob[];
        run(values: KnobValues, invocation: CommandInvocation): Promise<LoginOutcome>;
    };
    /** Passed to `store.remove`: a reason refuses removing that id. */
    protect?: RemoveOptions['protect'];
}
export interface QuotaSectionOptions {
    /** The quota scope to show (`all` or a model family); defaults to `all`. */
    scope?: string;
    /**
     * Checks quota now for the named rows. Without it, the menu asks the store
     * for a reading of each row and waits for the pulls to settle.
     */
    check?(ids: readonly string[], invocation: CommandInvocation): Promise<void>;
}
export interface RoutingSectionOptions {
    /**
     * Show how long the plugin may wait for the current account's limit to
     * reset before switching. Opt in only when the plugin supports that policy.
     */
    sameAccountWait?: boolean;
    /**
     * Further `routing.mode` values the plugin routes as `ordered` with the
     * former main row moved (`main-first`, `fallback-first`), offered between
     * `ordered` and `sticky-balanced`.
     */
    orderedVariants?: MenuChoice[];
    formerMainId?: string;
    /**
     * The vault accounts' routing order, for a plugin that can run in vault
     * mode. Called on each build; return the order while the plugin routes
     * through vault accounts and undefined otherwise. While it returns one, the
     * section shows and sets the vault accounts' order (by the name the menu
     * shows for each account) instead of the pool roster's. Wire it to
     * `ClaustrumConsumer.snapshot()` and `ClaustrumConsumer.reorder`, or to
     * `readVaultRoster` and `reorderVaultRoster` for a plugin without a
     * consumer.
     */
    vaultOrder?: () => VaultRoutingOrder | undefined | Promise<VaultRoutingOrder | undefined>;
}
/**
 * The order vault accounts are tried in, as the Routing section reads and
 * sets it in vault mode. Shaped after `/claustrum`'s roster, without
 * importing it, so the menu does not need the vault client.
 */
export interface VaultRoutingOrder {
    /**
     * Every vault roster row, in roster (routing) order: its route id and the
     * name the plugin shows for that account (the roster row's `label`, or its
     * email). Route ids are long and opaque, so the section shows and accepts
     * labels; a route id is still accepted wherever a label is.
     */
    rows: readonly {
        id: string;
        label: string;
    }[];
    /**
     * Sets the order. `ids` are route ids, every one exactly once. Forward the
     * shown `expectedOrder` to `ClaustrumConsumer.reorder` or `reorderVaultRoster`
     * so they can refuse a concurrent change without writing.
     */
    reorder(ids: readonly string[], options?: {
        expectedOrder?: readonly string[];
    }): Promise<{
        ids: readonly string[];
        outcome: 'reordered' | 'unchanged' | 'conflict';
    }>;
}
export interface LimitsSectionOptions {
    /**
     * The quota window labels a floor can be set for. Defaults to every label
     * the pool's quota readings carry, or `primary` when there are none.
     */
    labels?: readonly string[];
}
/**
 * Where the Routing and Limits sections read and write the settings they show
 * (`routing.mode`, `routing.maxSameAccountWait`, `killswitch.enabled`,
 * `killswitch.accounts`). Without a port they use the account store's own
 * settings through `readSettings` and `updateSettings`. A plugin that moved
 * its settings to its own file (`./settings`) passes a port that translates
 * this store-shaped view to that file.
 */
export interface BuiltinSettingsPort {
    /** The current settings, in the store's settings shape. */
    read(): Promise<PoolSettings>;
    /**
     * Apply one menu change. `mutator` gets a private copy in the store's shape
     * and edits it in place or returns the whole next object, as with
     * `updateSettings`. A refusal is thrown and shown as the action's failure.
     */
    update(mutator: SettingsMutator): Promise<void>;
}
export interface BuiltinOptions {
    store: PoolStore;
    extraLocks?: readonly PoolLockSpec[];
    settings?: BuiltinSettingsPort;
    now: () => number;
    onSettingsReadError?: (error: unknown) => void;
    accounts?: AccountsSectionOptions;
    quota?: QuotaSectionOptions;
    routing?: RoutingSectionOptions;
    limits?: LimitsSectionOptions;
}
/** `disabledReason` recorded when the user disables an account from the menu. */
export declare const MENU_DISABLED_REASON = "disabled from the command menu";
/** The four built-in sections, in their fixed order, from one read of the store. */
export declare function builtinSections(options: BuiltinOptions): Promise<ResolvedSection[]>;

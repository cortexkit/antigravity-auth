/**
 * The `/antigravity` command menu, shared by every host adapter.
 *
 * The menu itself (payloads, confirmation, redaction, per-invocation
 * isolation and action dispatch) is common-auth's public `./commands` entry;
 * this module only supplies Antigravity's section bodies. The Accounts,
 * Quota, Routing and Limits slots replace the library's store-backed
 * built-ins, because the built-ins would put each account's row id and
 * recorded identity (its email) into the payload a renderer receives.
 *
 * Accounts are shown by position ("Account 2") and carry an opaque item id:
 * a random string bound for the life of the menu to one exact credential
 * (row id, credential epoch and recorded identity). An action runs against
 * the credential captured in the read that built it, and the repository
 * refuses it if that credential has since changed. Item ids are never reused
 * for another credential and positions are never accepted as targets.
 *
 * Nothing here imports a host SDK; the commands module, the account source
 * and the settings arrive from the caller.
 */

import { randomBytes } from 'node:crypto'

import { rowRefKey } from './account-identity.ts'
import type {
  AccountRepository,
  AccountRepositoryRead,
  AccountRow,
  RoutingTarget,
  RowRef,
} from './account-repository-types.ts'
import type { CommonAuthCommandsModule } from './common-auth-runtime.ts'
import { formatAntigravityQuota } from './quota-presentation.ts'

type Commands = CommonAuthCommandsModule
type CommandMenu = ReturnType<Commands['createCommandMenu']>
type CommandMenuOptions = Parameters<Commands['createCommandMenu']>[0]
type PluginSection = NonNullable<CommandMenuOptions['cache']>
type PluginExtraSection = NonNullable<CommandMenuOptions['extras']>[number]
type SectionContent = Awaited<ReturnType<PluginSection['build']>>
type ItemDefinition = NonNullable<SectionContent['items']>[number]
type ActionDefinition = NonNullable<ItemDefinition['actions']>[number]
type ActionOutcome = Exclude<
  Awaited<ReturnType<ActionDefinition['run']>>,
  string
>
type CommandInvocation = Parameters<PluginSection['build']>[0]

/** The slash command's name, without the slash. */
export const ANTIGRAVITY_MENU_COMMAND = 'antigravity'
export const ANTIGRAVITY_MENU_TITLE = 'Antigravity'

/** `disabledReason` recorded when the user disables an account from the menu. */
export const ANTIGRAVITY_MENU_DISABLED_REASON = 'disabled from the command menu'

/** The account operations the menu reads and writes. */
export type AntigravityMenuAccounts = Pick<
  AccountRepository,
  'read' | 'setEnabled' | 'remove' | 'selectAccount'
> &
  Partial<Pick<AccountRepository, 'updateMetadata'>>

/** Account selection and killswitch values shown by the settings sections. */
export interface AntigravityMenuSettings {
  readonly selectionStrategy: 'sticky' | 'round-robin' | 'hybrid' | 'vault'
  readonly killswitch: {
    readonly enabled: boolean
    readonly minimumRemainingPercent: number
  }
  /**
   * The settings file name the Routing section names; defaults to the
   * shared `antigravity-auth.jsonc`. A separate install still reads its
   * settings from `antigravity.json`.
   */
  readonly configuredIn?: string
  /** Extra lines for the Limits section, such as floors the settings move could not keep. */
  readonly notices?: readonly string[]
}

/**
 * A settings write the host refused with fixed text. Menu actions show the
 * text and code instead of failing, and the text never carries an error
 * message.
 */
export class AntigravityMenuRefusal extends Error {
  override readonly name = 'AntigravityMenuRefusal'
  constructor(
    readonly text: string,
    readonly code: string,
  ) {
    super(text)
  }
}

/**
 * The location's operator settings. `read` is called for every section
 * build, so the menu always shows the current values; only the killswitch update
 * method writes.
 */
export interface AntigravityMenuSettingsSource {
  read(): AntigravityMenuSettings | Promise<AntigravityMenuSettings>
  updateKillswitch(next: AntigravityMenuSettings['killswitch']): Promise<void>
}

/**
 * The outcome of one quota check over the menu's accounts. `checked` counts
 * readings taken and recorded for exactly the credential they were asked
 * for; `notChecked` counts the rest (refused because the credential changed
 * or is unusable, or failed).
 */
export interface AntigravityQuotaCheckReport {
  readonly checked: number
  readonly notChecked: number
}

/** Options both menu modes share; the host's sections and the menu plumbing. */
interface AntigravityMenuSharedOptions {
  /** common-auth's public `./commands` entry, as `loadCommonAuthCommands` returns it. */
  readonly commands: Commands
  readonly cache?: PluginSection
  readonly diagnostics?: PluginSection
  readonly extras?: readonly PluginExtraSection[]
  readonly logger?: CommandMenuOptions['logger']
  readonly redaction?: CommandMenuOptions['redaction']
  readonly now?: () => number
}

/**
 * A menu over an account repository (OpenCode): this module builds the
 * Accounts, Quota, Routing and Limits sections from the repository and the
 * location's operator settings.
 */
export interface AntigravityRepositoryMenuOptions
  extends AntigravityMenuSharedOptions {
  readonly source: 'repository'
  readonly accounts: AntigravityMenuAccounts
  readonly settings: AntigravityMenuSettingsSource
  /**
   * Checks quota now for exactly the given account credentials and reports
   * how many readings were taken. Without it the Quota section offers no
   * check action.
   */
  readonly refreshQuota?: (
    refs: readonly RowRef[],
    invocation: CommandInvocation,
  ) => Promise<AntigravityQuotaCheckReport>
  /**
   * The host's login. It returns the text to show; the host owns the OAuth
   * flow (browser, callback, manual paste) and adds the account itself.
   */
  readonly login?: {
    readonly label?: string
    readonly knobs?: ActionDefinition['knobs']
    run(
      invocation: CommandInvocation,
      values: Parameters<ActionDefinition['run']>[0]['values'],
    ): Promise<string | ActionOutcome>
  }
  /**
   * Per-account quota floors the host keeps. Without it the account items
   * offer no floor action.
   */
  readonly accountLimits?: AntigravityAccountLimitSource
  /**
   * Per-account model lists the host keeps. Without it the account items
   * show no model list and offer no Models action.
   */
  readonly accountModels?: AntigravityAccountModelSource
  /**
   * The host's re-authentication of one account: a fresh sign-in that
   * replaces exactly the credential named by the captured reference. It may
   * finish later (a browser sign-in); it reports through the invocation.
   * Without it the account items offer no Reauthorize action.
   */
  readonly reauthorize?: {
    readonly label?: string
    run(
      ref: RowRef,
      invocation: CommandInvocation,
    ): Promise<string | ActionOutcome>
  }
  /** Item id source; defaults to 128 random bits. */
  readonly createItemId?: () => string
}

/**
 * A per-account minimum remaining quota, kept by the host. The menu hands it
 * the exact credential reference captured for the item, never a position,
 * an id shown to the user or a value derived from a token; how the floor is
 * stored stays private to the host. `write` answers `stale` (or throws the
 * repository's attribution failure) when that credential is no longer the
 * row's current one, and then writes nothing.
 */
export interface AntigravityAccountLimitSource {
  /** The account's own floor, or null when it follows the global floor. */
  read(ref: RowRef): number | null | Promise<number | null>
  /** Sets the floor; null returns the account to the global floor. */
  write(
    ref: RowRef,
    minimumRemainingPercent: number | null,
  ): Promise<'applied' | 'stale'>
}

/** The four account slots, each supplied by the host. */
export interface AntigravityMenuSections {
  readonly accounts: PluginSection
  readonly quota: PluginSection
  readonly routing: PluginSection
  readonly limits: PluginSection
}

/**
 * A menu whose account slots the host builds itself (a single login or a
 * vault-held account, with no account rows to expose). No repository is
 * read or written; the host's items and actions run through the same
 * library dispatcher.
 */
export interface AntigravitySectionsMenuOptions
  extends AntigravityMenuSharedOptions {
  readonly source: 'sections'
  readonly sections: AntigravityMenuSections
}

export type AntigravityCommandMenuOptions =
  | AntigravityRepositoryMenuOptions
  | AntigravitySectionsMenuOptions

// ---------------------------------------------------------------------------
// Item ids
// ---------------------------------------------------------------------------

/**
 * Opaque item ids, one per exact credential for the life of the menu. A
 * credential that changes gets a new id; the old one is never reissued.
 */
interface ItemIds {
  idFor(ref: RowRef): string
}

function createItemIds(create: () => string): ItemIds {
  const byRef = new Map<string, string>()
  const issued = new Set<string>()
  return {
    idFor(ref) {
      const key = rowRefKey(ref)
      const existing = byRef.get(key)
      if (existing !== undefined) return existing
      let id = create()
      while (issued.has(id)) id = create()
      issued.add(id)
      byRef.set(key, id)
      return id
    },
  }
}

function randomItemId(): string {
  return `acct-${randomBytes(16).toString('base64url')}`
}

// ---------------------------------------------------------------------------
// Row text
// ---------------------------------------------------------------------------

type ReadyRead = Extract<AccountRepositoryRead, { status: 'ready' }>

function notReadyLines(read: AccountRepositoryRead): string[] {
  switch (read.status) {
    case 'ready':
      return []
    case 'pending-migration':
      return [
        'The account store is waiting for migration. Run `antigravity-auth migrate --offline`.',
      ]
    case 'management-pending':
      return ['An account operation is still finishing; try again shortly.']
    case 'error':
      return [`The account store could not be read (${read.file} file).`]
  }
}

function isActive(read: ReadyRead, ref: RowRef): boolean {
  const active = read.routing?.activeRow
  return (
    active !== undefined &&
    active !== null &&
    rowRefKey(active) === rowRefKey(ref)
  )
}

/** What blocks the row, from its metadata; never its email or reason text. */
function blockOf(row: AccountRow): string | undefined {
  if (row.metadata.status !== 'present') return 'metadata unavailable'
  const metadata = row.metadata.metadata
  if (metadata.verificationRequired === true) return 'verification required'
  if (metadata.accountIneligible === true) return 'ineligible'
  return undefined
}

function statusOf(row: AccountRow, now: number): string {
  if (!row.enabled) return 'disabled'
  const block = blockOf(row)
  if (block) return block
  if (row.metadata.status === 'present') {
    const until = row.metadata.metadata.coolingDownUntil
    if (typeof until === 'number' && until > now) return 'cooling down'
  }
  return row.usable ? 'ready' : 'unusable'
}

function quotaLine(row: AccountRow, position: number): string {
  const quota = row.quota.status === 'present' ? row.quota.quota : undefined
  return `Account ${position + 1}: ${formatAntigravityQuota(quota, { now: Date.now() })}`
}

function failure(text: string, code: string): ActionOutcome {
  return { ok: false, text, code }
}

/** Repository failures that mean the captured credential has changed. */
const STALE_KINDS = new Set(['attribution', 'unknown-row', 'id-removed'])

function staleOrRethrow(error: unknown): ActionOutcome {
  if (error instanceof AntigravityMenuRefusal)
    return failure(error.text, error.code)
  const kind =
    typeof error === 'object' &&
    error !== null &&
    'failure' in error &&
    typeof error.failure === 'object' &&
    error.failure !== null &&
    'kind' in error.failure
      ? error.failure.kind
      : undefined
  if (typeof kind === 'string' && STALE_KINDS.has(kind))
    return failure(
      'That account changed since the menu was opened; nothing was changed.',
      'stale-account',
    )
  throw error
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

const ROUTING_TARGETS: readonly { value: RoutingTarget; label: string }[] = [
  { value: 'active', label: 'All models' },
  { value: 'claude', label: 'Claude models' },
  { value: 'gemini', label: 'Gemini models' },
]

function isRoutingTarget(value: unknown): value is RoutingTarget {
  return ROUTING_TARGETS.some((target) => target.value === value)
}

/** The account item's re-authentication action, over the host's sign-in. */
function reauthorizeAction(
  reauthorize: NonNullable<AntigravityRepositoryMenuOptions['reauthorize']>,
  ref: RowRef,
): ActionDefinition {
  return {
    id: 'reauthorize',
    label: reauthorize.label ?? 'Reauthorize',
    description: "Sign in again to replace this account's saved login.",
    run: ({ invocation }) => reauthorize.run(ref, invocation),
  }
}

/** The account item's quota floor action, over the host's floor source. */
function floorAction(
  source: AntigravityAccountLimitSource,
  ref: RowRef,
  position: number,
  floor: number | null,
): ActionDefinition {
  return {
    id: 'limit',
    label: 'Set quota floor',
    description:
      'Stop using this account below this remaining quota; leave empty to follow the global floor.',
    knobs: [
      {
        kind: 'number',
        id: 'minimumRemainingPercent',
        label: 'Minimum remaining percent',
        ...(floor !== null ? { value: floor } : {}),
        min: 0,
        max: 100,
      },
    ],
    run: async ({ values }) => {
      const value = values.minimumRemainingPercent
      const next = typeof value === 'number' ? value : null
      let outcome: 'applied' | 'stale'
      try {
        outcome = await source.write(ref, next)
      } catch (error) {
        return staleOrRethrow(error)
      }
      if (outcome === 'stale')
        return failure(
          'That account changed since the menu was opened; nothing was changed.',
          'stale-account',
        )
      return next === null
        ? `Account ${position + 1} follows the global quota floor`
        : `Account ${position + 1} quota floor set to ${next}%`
    },
  }
}

/**
 * Fixed text for a model-list write that is refused before anything is
 * saved. None of it carries a status code, an account id or an email.
 */
export const ACCOUNT_MODELS_REFUSAL_TEXT = {
  'empty-list':
    'Choose at least one model, or All models. To stop using the account, disable it instead. Nothing was changed.',
  'unknown-only':
    'None of those models is one Antigravity serves, so nothing was changed.',
  unavailable:
    'Account models are set in antigravity-auth.jsonc, which this install does not use, so nothing was changed.',
} as const

/**
 * An account's model list as the menu shows it: `null` when the account
 * serves every model, `deny-all` when the setting can't be used and nothing
 * earlier is known, otherwise the list's model names.
 */
export type AntigravityAccountModelList = readonly string[] | null | 'deny-all'

/** The detail text of an account's model list. */
export function accountModelsText(list: AntigravityAccountModelList): string {
  if (list === null) return 'All models'
  if (list === 'deny-all') return 'No models until account_models is fixed'
  return list.join(', ')
}

/**
 * The per-account model lists a host keeps (`account_models`). The menu
 * hands `read` and `write` the exact credential reference captured for the
 * item; the host keys the list by that account's stable id, which is never
 * shown. `write` answers `stale` (or throws the repository's attribution
 * failure) when that credential is no longer the row's current one, and
 * throws `AntigravityMenuRefusal` with fixed text when nothing can be saved.
 */
export interface AntigravityAccountModelSource {
  /** The models a list may name, as the menu offers them. */
  readonly catalog: readonly string[]
  /** Whether lists can be written now; otherwise they are only shown. */
  writable(): boolean
  read(
    ref: RowRef,
  ): AntigravityAccountModelList | Promise<AntigravityAccountModelList>
  /** Sets the list; null returns the account to serving every model. */
  write(
    ref: RowRef,
    models: readonly string[] | null,
  ): Promise<'applied' | 'stale'>
}

const ALL_MODELS_KNOB = 'all-models'

/**
 * The "Models" action of one account: an "All models" switch and one switch
 * per catalog model. Every host builds it the same way; `write` is the
 * host's own, keyed by the account's stable id.
 */
export function accountModelsAction(input: {
  readonly catalog: readonly string[]
  readonly current: AntigravityAccountModelList
  readonly label: string
  write(models: readonly string[] | null): Promise<'applied' | 'stale'>
}): ActionDefinition {
  const current = input.current
  const listed = new Set(Array.isArray(current) ? current : [])
  return {
    id: 'models',
    label: 'Models',
    description:
      "Choose the models this account serves. A restricted account won't serve other models, even when it's the last account with quota.",
    knobs: [
      {
        kind: 'toggle',
        id: ALL_MODELS_KNOB,
        label: 'All models',
        value: current === null,
      },
      ...input.catalog.map((model) => ({
        kind: 'toggle' as const,
        id: model,
        label: model,
        value: current === null || listed.has(model),
      })),
    ],
    run: async ({ values }) => {
      const models =
        values[ALL_MODELS_KNOB] === true
          ? null
          : input.catalog.filter((model) => values[model] === true)
      if (models !== null && models.length === 0)
        return failure(
          ACCOUNT_MODELS_REFUSAL_TEXT['empty-list'],
          'invalid-input',
        )
      let outcome: 'applied' | 'stale'
      try {
        outcome = await input.write(models)
      } catch (error) {
        return staleOrRethrow(error)
      }
      if (outcome === 'stale')
        return failure(
          'That account changed since the menu was opened; nothing was changed.',
          'stale-account',
        )
      return models === null
        ? `${input.label} serves all models`
        : `${input.label} serves ${accountModelsText(models)}`
    },
  }
}

function accountsSection(
  options: AntigravityRepositoryMenuOptions,
  ids: ItemIds,
  now: () => number,
): PluginSection {
  const accounts = options.accounts
  return {
    title: 'Accounts',
    async build() {
      const read = await accounts.read()
      const sectionActions: ActionDefinition[] = options.login
        ? [
            {
              id: 'add',
              label: options.login.label ?? 'Add account',
              ...(options.login.knobs ? { knobs: options.login.knobs } : {}),
              run: ({ invocation, values }) =>
                options.login
                  ? options.login.run(invocation, values)
                  : Promise.resolve(
                      failure('Login is unavailable.', 'refused'),
                    ),
            },
          ]
        : []
      if (read.status !== 'ready')
        return { lines: notReadyLines(read), actions: sectionActions }
      const at = now()
      const limitSource = options.accountLimits
      const floors = limitSource
        ? await Promise.all(read.rows.map((row) => limitSource.read(row.ref)))
        : []
      const modelSource = options.accountModels
      const modelLists = modelSource
        ? await Promise.all(read.rows.map((row) => modelSource.read(row.ref)))
        : []
      const modelsWritable = modelSource?.writable() ?? false
      const items: ItemDefinition[] = read.rows.map((row, position) => {
        const floor = floors[position] ?? null
        const models = modelSource ? (modelLists[position] ?? null) : undefined
        const ref = row.ref
        const active = isActive(read, ref)
        const actions: ActionDefinition[] = [
          row.enabled
            ? {
                id: 'disable',
                label: 'Disable',
                run: async () => {
                  try {
                    await accounts.setEnabled(ref, {
                      enabled: false,
                      actor: 'user',
                      reason: ANTIGRAVITY_MENU_DISABLED_REASON,
                    })
                  } catch (error) {
                    return staleOrRethrow(error)
                  }
                  return `Account ${position + 1} disabled`
                },
              }
            : {
                id: 'enable',
                label: 'Enable',
                run: async () => {
                  try {
                    await accounts.setEnabled(ref, {
                      enabled: true,
                      actor: 'user',
                    })
                  } catch (error) {
                    return staleOrRethrow(error)
                  }
                  return `Account ${position + 1} enabled`
                },
              },
          {
            id: 'select',
            label: 'Use this account',
            knobs: [
              {
                kind: 'choice',
                id: 'target',
                label: 'For',
                choices: ROUTING_TARGETS.map((target) => ({
                  value: target.value,
                  label: target.label,
                })),
                value: 'active',
              },
            ],
            run: async ({ values }) => {
              const target = values.target ?? 'active'
              if (!isRoutingTarget(target))
                return failure('Choose which models to route.', 'invalid-input')
              try {
                await accounts.selectAccount(target, ref)
              } catch (error) {
                return staleOrRethrow(error)
              }
              return `Account ${position + 1} selected`
            },
          },
          {
            id: 'remove',
            label: 'Remove',
            irreversible: true,
            confirm: `Remove account ${position + 1}? Its saved login is deleted.`,
            run: async () => {
              try {
                await accounts.remove(ref)
              } catch (error) {
                return staleOrRethrow(error)
              }
              return `Account ${position + 1} removed`
            },
          },
          ...(limitSource
            ? [floorAction(limitSource, ref, position, floor)]
            : []),
          ...(modelSource && modelsWritable && models !== undefined
            ? [
                accountModelsAction({
                  catalog: modelSource.catalog,
                  current: models,
                  label: `Account ${position + 1}`,
                  write: (next) => modelSource.write(ref, next),
                }),
              ]
            : []),
          ...(options.reauthorize
            ? [reauthorizeAction(options.reauthorize, ref)]
            : []),
          ...(accounts.updateMetadata
            ? [
                clearLimitsAction(async () => {
                  await accounts.updateMetadata!(ref, (metadata) =>
                    metadata
                      ? {
                          kind: 'set',
                          metadata: {
                            ...metadata,
                            rateLimitResetTimes: {},
                            rateLimitWrittenAt: {},
                            ...(metadata.rateLimitWindow
                              ? { rateLimitWindow: {} }
                              : {}),
                            ...(metadata.rateLimitCause
                              ? { rateLimitCause: {} }
                              : {}),
                            rateLimitClearedAt: now(),
                          },
                        }
                      : { kind: 'keep' },
                  )
                }),
              ]
            : []),
        ]
        return {
          id: ids.idFor(ref),
          label: `Account ${position + 1}`,
          detail: `${statusOf(row, at)}${active ? ' · active' : ''}${floor !== null ? ` · floor ${floor}%` : ''}${models !== undefined ? ` · ${accountModelsText(models)}` : ''}`,
          facts: {
            status: statusOf(row, at),
            active,
            ...(floor !== null ? { quotaFloorPercent: floor } : {}),
            ...(models !== undefined
              ? { models: accountModelsText(models) }
              : {}),
          },
          actions,
        }
      })
      return {
        lines:
          items.length === 0
            ? ['No accounts yet.']
            : [`${items.length} accounts`],
        items,
        actions: sectionActions,
      }
    },
  }
}

/** Fixed text keeps account identity and upstream error details out of refusals. */
export function clearLimitsAction(
  clear: () => Promise<void>,
): ActionDefinition {
  return {
    id: 'clear-limits',
    label: 'Clear limits',
    run: async () => {
      try {
        await clear()
        return 'Limits cleared.'
      } catch {
        return failure(
          'Limits could not be cleared. Refresh and try again.',
          'refused',
        )
      }
    },
  }
}

function quotaSection(
  options: AntigravityRepositoryMenuOptions,
): PluginSection {
  return {
    title: 'Quota',
    async build() {
      const read = await options.accounts.read()
      if (read.status !== 'ready') return { lines: notReadyLines(read) }
      const refs = read.rows.map((row) => row.ref)
      const refresh = options.refreshQuota
      return {
        lines:
          read.rows.length === 0
            ? ['No accounts yet.']
            : read.rows.map((row, position) => quotaLine(row, position)),
        actions: refresh
          ? [
              {
                id: 'refresh',
                label: 'Check quota now',
                run: async ({ invocation }) => {
                  const report = await refresh(refs, invocation)
                  return quotaCheckOutcome(report)
                },
              },
            ]
          : [],
      }
    },
  }
}

/** What a quota check shows: never success when no reading was taken. */
export function quotaCheckOutcome(
  report: AntigravityQuotaCheckReport,
): string | ActionOutcome {
  const total = report.checked + report.notChecked
  if (total === 0) return 'No accounts to check'
  if (report.checked === 0)
    return failure(
      `Quota could not be checked for any of the ${total} accounts.`,
      'quota-unavailable',
    )
  if (report.notChecked === 0)
    return `Quota checked for ${report.checked} of ${total} accounts`
  return `Quota checked for ${report.checked} of ${total} accounts; ${report.notChecked} could not be checked`
}

/**
 * The Routing and Limits sections over a settings source, for a host that
 * supplies its own account slots (sections mode) but keeps the same
 * operator settings as the repository-mode menu.
 */
export function antigravitySettingsSections(
  settings: AntigravityMenuSettingsSource,
): Pick<AntigravityMenuSections, 'routing' | 'limits'> {
  return {
    routing: routingSection({ settings }),
    limits: limitsSection({ settings }),
  }
}

function onOff(value: boolean): string {
  return value ? 'on' : 'off'
}

function routingSection(options: {
  readonly settings: AntigravityMenuSettingsSource
}): PluginSection {
  return {
    title: 'Routing',
    async build() {
      const settings = await options.settings.read()
      const strategy = settings.selectionStrategy
      const explanations = {
        sticky: 'Keep the current account until it is unavailable.',
        'round-robin': 'Rotate among available accounts for each request.',
        hybrid: 'Choose available accounts using health and quota signals.',
        vault: "Selection follows the vault's served accounts.",
      }
      return {
        lines:
          strategy === 'vault'
            ? [explanations.vault]
            : [
                `Account selection strategy: ${strategy}`,
                explanations[strategy],
                `Configured in ${settings.configuredIn ?? 'antigravity-auth.jsonc'}: account_selection_strategy`,
              ],
      }
    },
  }
}

function limitsSection(options: {
  readonly settings: AntigravityMenuSettingsSource
}): PluginSection {
  return {
    title: 'Limits',
    async build() {
      const settings = await options.settings.read()
      const current = settings.killswitch
      return {
        lines: [
          `Quota killswitch: ${onOff(current.enabled)}`,
          `Stop using an account below: ${current.minimumRemainingPercent}% remaining`,
          ...(settings.notices ?? []),
        ],
        actions: [
          {
            id: 'set',
            label: 'Change limits',
            knobs: [
              {
                kind: 'toggle',
                id: 'enabled',
                label: 'Quota killswitch',
                value: current.enabled,
              },
              {
                kind: 'number',
                id: 'minimumRemainingPercent',
                label: 'Minimum remaining percent',
                value: current.minimumRemainingPercent,
                min: 0,
                max: 100,
              },
            ],
            run: async ({ values }) => {
              const latest = (await options.settings.read()).killswitch
              try {
                await options.settings.updateKillswitch({
                  enabled:
                    typeof values.enabled === 'boolean'
                      ? values.enabled
                      : latest.enabled,
                  minimumRemainingPercent:
                    typeof values.minimumRemainingPercent === 'number'
                      ? values.minimumRemainingPercent
                      : latest.minimumRemainingPercent,
                })
              } catch (error) {
                if (error instanceof AntigravityMenuRefusal)
                  return failure(error.text, error.code)
                throw error
              }
              return 'Limits updated'
            },
          },
        ],
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

const SECTION_SLOTS = ['accounts', 'quota', 'routing', 'limits'] as const

function isPluginSection(value: unknown): value is PluginSection {
  return (
    typeof value === 'object' &&
    value !== null &&
    'title' in value &&
    typeof value.title === 'string' &&
    'build' in value &&
    typeof value.build === 'function'
  )
}

/** The four account slots for the chosen mode; refuses an incomplete mode. */
function accountSlots(
  options: AntigravityCommandMenuOptions,
): AntigravityMenuSections {
  switch (options.source) {
    case 'repository': {
      if (
        typeof options.accounts?.read !== 'function' ||
        typeof options.settings?.read !== 'function'
      ) {
        throw new TypeError(
          'repository menu mode needs an account repository and a settings source',
        )
      }
      const ids = createItemIds(options.createItemId ?? randomItemId)
      const now = options.now ?? Date.now
      return {
        accounts: accountsSection(options, ids, now),
        quota: quotaSection(options),
        routing: routingSection(options),
        limits: limitsSection(options),
      }
    }
    case 'sections': {
      const sections = options.sections
      for (const slot of SECTION_SLOTS) {
        if (!isPluginSection(sections?.[slot])) {
          throw new TypeError(`sections menu mode needs a ${slot} section`)
        }
      }
      return sections
    }
    default: {
      const unsupported: never = options
      void unsupported
      throw new TypeError('the menu source must be repository or sections')
    }
  }
}

/**
 * Builds the `/antigravity` menu on common-auth's `createCommandMenu`. The
 * four account slots replace the library's store-backed built-ins in both
 * modes, so no pool store is passed; Cache, Diagnostics and extras are the
 * host's.
 */
export function createAntigravityCommandMenu(
  options: AntigravityCommandMenuOptions,
): CommandMenu {
  const replace = accountSlots(options)
  return options.commands.createCommandMenu({
    command: ANTIGRAVITY_MENU_COMMAND,
    title: ANTIGRAVITY_MENU_TITLE,
    replace: {
      accounts: replace.accounts,
      quota: replace.quota,
      routing: replace.routing,
      limits: replace.limits,
    },
    ...(options.cache ? { cache: options.cache } : {}),
    ...(options.diagnostics ? { diagnostics: options.diagnostics } : {}),
    ...(options.extras ? { extras: options.extras } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.redaction ? { redaction: options.redaction } : {}),
    ...(options.now ? { now: options.now } : {}),
  })
}

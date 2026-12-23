import type { ProviderModel } from './model-types.ts'
import type { ThinkingTier } from './transform/types.ts'

export type ModelThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

export interface ModelThinkingConfig {
  thinkingBudget: number
}

export interface ModelVariant {
  thinkingLevel?: ModelThinkingLevel
  thinkingConfig?: ModelThinkingConfig
  disabled?: boolean
}

export interface ModelLimit {
  context: number
  output: number
}

export type ModelModality = 'text' | 'image' | 'pdf'
export type ModelQuotaGroup = 'gemini' | 'non-gemini' | 'gemini-argon'

export interface ModelModalities {
  input: ModelModality[]
  output: ModelModality[]
}

export interface OpencodeModelDefinition extends ProviderModel {
  id: string
  name: string
  release_date: string
  attachment: boolean
  reasoning: boolean
  temperature: boolean
  tool_call: boolean
  limit: ModelLimit
  modalities: ModelModalities
  cost: {
    input: number
    output: number
  }
  options: Record<string, unknown>
  variants?: Record<string, ModelVariant>
}

export type OpencodeModelDefinitions = Record<string, OpencodeModelDefinition>

interface OpencodeModelDefinitionInput {
  name: string
  reasoning: boolean
  limit: ModelLimit
  modalities: ModelModalities
  variants?: Record<string, ModelVariant>
}

interface AntigravityTieredRouteMetadata {
  defaultModel: string
  byTier: Partial<Record<ThinkingTier, string>>
}

interface GeminiFlashRouteMetadata {
  antigravity: AntigravityTieredRouteMetadata
}

const DEFAULT_MODALITIES: ModelModalities = {
  input: ['text', 'image', 'pdf'],
  output: ['text'],
}

const MODEL_RELEASE_DATE = ''
const DEFAULT_COST = { input: 0, output: 0 }
const DEFAULT_OPTIONS: Record<string, unknown> = {}

function defineModel(
  id: string,
  model: OpencodeModelDefinitionInput,
): OpencodeModelDefinition {
  return {
    id,
    release_date: MODEL_RELEASE_DATE,
    attachment: model.modalities.input.some((modality) => modality !== 'text'),
    temperature: true,
    tool_call: true,
    cost: { ...DEFAULT_COST },
    options: { ...DEFAULT_OPTIONS },
    ...model,
  }
}

export interface AgyNativeModelDefinition {
  displayName: string
  maxTokens?: number
  maxOutputTokens?: number
  model: string
  thinkingBudget?: number
  thinkingLevel?: number
  supportsThinking?: boolean
  supportsAdaptiveThinking?: boolean
  vertexModelId?: string
}

// Keep server wire IDs exact; grouped picker names resolve separately.
export const AGY_NATIVE_MODEL_DEFINITIONS: Readonly<
  Record<string, AgyNativeModelDefinition>
> = {
  // Antigravity server catalog, limited to the four routes listed by agy 1.6.3.
  'gemini-helium-low': {
    displayName: 'Gemini Helium (Low)',
    maxTokens: 1048576,
    maxOutputTokens: 262144,
    model: 'MODEL_PLACEHOLDER_M558',
    supportsThinking: true,
  },
  'gemini-helium-medium': {
    displayName: 'Gemini Helium (Medium)',
    maxTokens: 1048576,
    maxOutputTokens: 262144,
    model: 'MODEL_PLACEHOLDER_M557',
    supportsThinking: true,
  },
  'gemini-helium-high': {
    displayName: 'Gemini Helium (High)',
    maxTokens: 1048576,
    maxOutputTokens: 262144,
    model: 'MODEL_PLACEHOLDER_M556',
    supportsThinking: true,
  },
  'gemini-helium-xhigh': {
    displayName: 'Gemini Helium (XHigh)',
    maxTokens: 1048576,
    maxOutputTokens: 262144,
    model: 'MODEL_PLACEHOLDER_M559',
    supportsThinking: true,
  },
  // Native CLI 1.5.9 catalog: all four Neon routes share the same limits.
  'gemini-4-neon-low': {
    displayName: 'Gemini 4 Neon (Low)',
    maxTokens: 1048576,
    maxOutputTokens: 262144,
    model: 'MODEL_PLACEHOLDER_M534',
    supportsThinking: true,
  },
  'gemini-4-neon-medium': {
    displayName: 'Gemini 4 Neon (Medium)',
    maxTokens: 1048576,
    maxOutputTokens: 262144,
    model: 'MODEL_PLACEHOLDER_M533',
    supportsThinking: true,
  },
  'gemini-4-neon-high': {
    displayName: 'Gemini 4 Neon (High)',
    maxTokens: 1048576,
    maxOutputTokens: 262144,
    model: 'MODEL_PLACEHOLDER_M532',
    supportsThinking: true,
  },
  'gemini-4-neon-xhigh': {
    displayName: 'Gemini 4 Neon (XHigh)',
    maxTokens: 1048576,
    maxOutputTokens: 262144,
    model: 'MODEL_PLACEHOLDER_M535',
    supportsThinking: true,
  },
  // Context: Google's "Introducing Gemini 4 Hydrogen" announcement (12 Nov 2026).
  // Output caps and route enums: native CLI 1.5.5 capture (13 Nov 2026).
  'gemini-4-hydrogen-low': {
    displayName: 'Gemini 4 Hydrogen (Low)',
    maxTokens: 1048576,
    maxOutputTokens: 262144,
    model: 'MODEL_PLACEHOLDER_M527',
    supportsThinking: true,
  },
  'gemini-4-hydrogen-medium': {
    displayName: 'Gemini 4 Hydrogen (Medium)',
    maxTokens: 1048576,
    maxOutputTokens: 262144,
    model: 'MODEL_PLACEHOLDER_M526',
    supportsThinking: true,
  },
  'gemini-4-hydrogen-high': {
    displayName: 'Gemini 4 Hydrogen (High)',
    maxTokens: 1048576,
    maxOutputTokens: 262144,
    model: 'MODEL_PLACEHOLDER_M525',
    supportsThinking: true,
  },
  'gemini-4-hydrogen-xhigh': {
    displayName: 'Gemini 4 Hydrogen (XHigh)',
    maxTokens: 1048576,
    maxOutputTokens: 262144,
    model: 'MODEL_PLACEHOLDER_M528',
    supportsThinking: true,
  },
  'gemini-4-carbon-low': {
    displayName: 'Gemini 4 Carbon (Low)',
    maxTokens: 1048576,
    maxOutputTokens: 262144,
    model: 'MODEL_PLACEHOLDER_M438',
    thinkingLevel: 1,
    thinkingBudget: -1,
    supportsThinking: true,
  },
  'gemini-4-carbon-medium': {
    displayName: 'Gemini 4 Carbon (Medium)',
    maxTokens: 1048576,
    maxOutputTokens: 262144,
    model: 'MODEL_PLACEHOLDER_M437',
    thinkingLevel: 2,
    thinkingBudget: -1,
    supportsThinking: true,
  },
  'gemini-4-carbon-high': {
    displayName: 'Gemini 4 Carbon (High)',
    maxTokens: 1048576,
    maxOutputTokens: 262144,
    model: 'MODEL_PLACEHOLDER_M427',
    thinkingLevel: 3,
    thinkingBudget: -1,
    supportsThinking: true,
  },
  'claude-opus-5-5-low': {
    displayName: 'Claude Opus 5.5 (Low)',
    maxTokens: 1000000,
    maxOutputTokens: 128000,
    model: 'MODEL_PLACEHOLDER_M400',
    thinkingLevel: 1,
    supportsThinking: true,
    supportsAdaptiveThinking: true,
    vertexModelId: 'claude-opus-5-5@default',
  },
  'claude-opus-5-5-medium': {
    displayName: 'Claude Opus 5.5 (Medium)',
    maxTokens: 1000000,
    maxOutputTokens: 128000,
    model: 'MODEL_PLACEHOLDER_M401',
    thinkingLevel: 2,
    supportsThinking: true,
    supportsAdaptiveThinking: true,
    vertexModelId: 'claude-opus-5-5@default',
  },
  'claude-opus-5-5-high': {
    displayName: 'Claude Opus 5.5 (High)',
    maxTokens: 1000000,
    maxOutputTokens: 128000,
    model: 'MODEL_PLACEHOLDER_M402',
    thinkingLevel: 3,
    supportsThinking: true,
    supportsAdaptiveThinking: true,
    vertexModelId: 'claude-opus-5-5@default',
  },
  'claude-sonnet-5-5-low': {
    displayName: 'Claude Sonnet 5.5 (Low)',
    maxTokens: 1000000,
    maxOutputTokens: 128000,
    model: 'MODEL_PLACEHOLDER_M403',
    thinkingLevel: 1,
    supportsThinking: true,
    supportsAdaptiveThinking: true,
    vertexModelId: 'claude-sonnet-5-5@default',
  },
  'claude-sonnet-5-5-medium': {
    displayName: 'Claude Sonnet 5.5 (Medium)',
    maxTokens: 1000000,
    maxOutputTokens: 128000,
    model: 'MODEL_PLACEHOLDER_M404',
    thinkingLevel: 2,
    supportsThinking: true,
    supportsAdaptiveThinking: true,
    vertexModelId: 'claude-sonnet-5-5@default',
  },
  'claude-sonnet-5-5-high': {
    displayName: 'Claude Sonnet 5.5 (High)',
    maxTokens: 1000000,
    maxOutputTokens: 128000,
    model: 'MODEL_PLACEHOLDER_M405',
    thinkingLevel: 3,
    supportsThinking: true,
    supportsAdaptiveThinking: true,
    vertexModelId: 'claude-sonnet-5-5@default',
  },
}

// Keep metadata for replaying and inspecting captures without advertising these routes.
const HISTORICAL_AGY_NATIVE_MODELS: Readonly<
  Record<string, AgyNativeModelDefinition>
> = {
  'gemini-4-argon-low': {
    displayName: 'Gemini 4 Argon (Low)',
    maxTokens: 1048576,
    maxOutputTokens: 65536,
    model: 'MODEL_PLACEHOLDER_M419',
    thinkingLevel: 1,
    thinkingBudget: -1,
    supportsThinking: true,
  },
  'gemini-4-argon-medium': {
    displayName: 'Gemini 4 Argon (Medium)',
    maxTokens: 1048576,
    maxOutputTokens: 65536,
    model: 'MODEL_PLACEHOLDER_M418',
    thinkingLevel: 2,
    thinkingBudget: -1,
    supportsThinking: true,
  },
  'gemini-4-argon-high': {
    displayName: 'Gemini 4 Argon (High)',
    maxTokens: 1048576,
    maxOutputTokens: 65536,
    model: 'MODEL_PLACEHOLDER_M417',
    thinkingLevel: 3,
    thinkingBudget: -1,
    supportsThinking: true,
  },
  'gemini-3.8-flash-high': {
    displayName: 'Gemini 3.8 Flash (High)',
    maxTokens: 1048576,
    maxOutputTokens: 65536,
    model: 'MODEL_PLACEHOLDER_M318',
    thinkingBudget: -1,
    supportsThinking: true,
  },
  'gemini-3.8-flash-medium': {
    displayName: 'Gemini 3.8 Flash (Medium)',
    maxTokens: 1048576,
    maxOutputTokens: 65536,
    model: 'MODEL_PLACEHOLDER_M319',
    thinkingBudget: 4000,
    supportsThinking: true,
  },
  'gemini-3.8-flash-low': {
    displayName: 'Gemini 3.8 Flash (Low)',
    maxTokens: 1048576,
    maxOutputTokens: 65536,
    model: 'MODEL_PLACEHOLDER_M320',
    thinkingBudget: 1000,
    supportsThinking: true,
  },
  'gpt-oss-120b-medium': {
    displayName: 'GPT-OSS 120B (Medium)',
    maxTokens: 131072,
    maxOutputTokens: 32768,
    model: 'MODEL_OPENAI_GPT_OSS_120B_MEDIUM',
    thinkingBudget: 8192,
    supportsThinking: true,
    vertexModelId: 'openai/gpt-oss-120b-maas',
  },
}

export function getAgyNativeModel(
  model: string,
): AgyNativeModelDefinition | undefined {
  const route = model.toLowerCase()
  return (
    AGY_NATIVE_MODEL_DEFINITIONS[route] ?? HISTORICAL_AGY_NATIVE_MODELS[route]
  )
}

// Shared by every retired Gemini and Claude route, so it names a current model
// of each family. It stays free of 429/5xx-style digit runs, which OpenCode 1
// would read as retryable.
export const RETIRED_AGY_MODEL_MESSAGE =
  'This Antigravity model is no longer offered. Use Gemini 4 Neon (antigravity-gemini-4-neon), or Claude Sonnet 5.5 or Opus 5.5.'

/** Withdrawn names remain readable in history, but cannot serve new requests. */
export function isRetiredAgyModel(model: string): boolean {
  const route = model
    .toLowerCase()
    .replace(/^antigravity-/, '')
    .replace(/^gemini-(?=claude-)/, '')
    .replace(/-preview(?:-customtools)?$/, '')
  return (
    (route.includes('image') ||
      /^claude-(opus|sonnet)-4-6(?:-thinking)?(?:-(?:minimal|low|medium|high))?$/.test(
        route,
      ) ||
      /^gemini-3\.1-pro(?:-(?:low|high))?$/.test(route) ||
      /^gemini-3\.5-flash(?:-(?:low|medium|high|extra-low))?$/.test(route) ||
      /^gemini-3\.[67]-flash(?:-(?:low|medium|high|tiered))?$/.test(route) ||
      // resolveModelWithTier recognizes this family by prefix for old transcripts.
      route.startsWith('gemini-3.8-flash') ||
      /^(?:gemini-4-argon|gpt-oss-120b)(?:-|$)/.test(route) ||
      route === 'gemini-3-flash-agent' ||
      route === 'gemini-pro-agent') &&
    !Object.hasOwn(AGY_NATIVE_MODEL_DEFINITIONS, route)
  )
}

const ALL_MODEL_DEFINITIONS: OpencodeModelDefinitions = {
  'antigravity-gemini-helium': defineModel('antigravity-gemini-helium', {
    name: 'Gemini Helium (Antigravity)',
    reasoning: true,
    limit: { context: 1048576, output: 262144 },
    modalities: DEFAULT_MODALITIES,
    variants: {
      low: { thinkingLevel: 'low' },
      medium: { thinkingLevel: 'medium' },
      high: { thinkingLevel: 'high' },
      xhigh: { thinkingLevel: 'xhigh' },
    },
  }),
  'antigravity-gemini-4-neon': defineModel('antigravity-gemini-4-neon', {
    name: 'Gemini 4 Neon (Antigravity)',
    reasoning: true,
    // Google's Antigravity model page gives Neon "up to 512K tokens", and the
    // Antigravity app compacts Neon chats at 512,000 tokens, although the
    // server model list reports 1,048,576. Hosts compact on this number, so
    // it follows the documented window (issue #123).
    limit: { context: 524288, output: 262144 },
    modalities: DEFAULT_MODALITIES,
    variants: {
      low: { thinkingLevel: 'low' },
      medium: { thinkingLevel: 'medium' },
      high: { thinkingLevel: 'high' },
      xhigh: { thinkingLevel: 'xhigh' },
    },
  }),
  'antigravity-gemini-4-hydrogen': defineModel(
    'antigravity-gemini-4-hydrogen',
    {
      name: 'Gemini 4 Hydrogen (Antigravity)',
      reasoning: true,
      limit: { context: 1048576, output: 262144 },
      modalities: DEFAULT_MODALITIES,
      variants: {
        low: { thinkingLevel: 'low' },
        medium: { thinkingLevel: 'medium' },
        high: { thinkingLevel: 'high' },
        xhigh: { thinkingLevel: 'xhigh' },
      },
    },
  ),
  'antigravity-gemini-4-carbon': defineModel('antigravity-gemini-4-carbon', {
    name: 'Gemini 4 Carbon (Antigravity)',
    reasoning: true,
    limit: { context: 1048576, output: 262144 },
    modalities: DEFAULT_MODALITIES,
    variants: {
      low: { thinkingLevel: 'low' },
      medium: { thinkingLevel: 'medium' },
      high: { thinkingLevel: 'high' },
    },
  }),
  'antigravity-claude-sonnet-5-5': defineModel(
    'antigravity-claude-sonnet-5-5',
    {
      name: 'Claude Sonnet 5.5 (Antigravity)',
      reasoning: true,
      limit: { context: 1000000, output: 128000 },
      modalities: DEFAULT_MODALITIES,
      variants: {
        low: { thinkingLevel: 'low' },
        medium: { thinkingLevel: 'medium' },
        high: { thinkingLevel: 'high' },
      },
    },
  ),
  'antigravity-claude-opus-5-5': defineModel('antigravity-claude-opus-5-5', {
    name: 'Claude Opus 5.5 (Antigravity)',
    reasoning: true,
    limit: { context: 1000000, output: 128000 },
    modalities: DEFAULT_MODALITIES,
    variants: {
      low: { thinkingLevel: 'low' },
      medium: { thinkingLevel: 'medium' },
      high: { thinkingLevel: 'high' },
    },
  }),
}

const RESOLVER_ALIASES: Record<string, string> = {
  'gemini-4-carbon-low': 'gemini-4-carbon',
  'gemini-4-carbon-medium': 'gemini-4-carbon',
  'gemini-4-carbon-high': 'gemini-4-carbon',
  'gemini-4-argon-low': 'gemini-4-argon',
  'gemini-4-argon-medium': 'gemini-4-argon',
  'gemini-4-argon-high': 'gemini-4-argon',
  'gemini-3.1-pro-low': 'gemini-3.1-pro',
  'gemini-3.1-pro-high': 'gemini-3.1-pro',
  'gemini-3-flash-low': 'gemini-3-flash',
  'gemini-3-flash-medium': 'gemini-3-flash',
  'gemini-3-flash-high': 'gemini-3-flash',
  'gemini-3.5-flash-medium': 'gemini-3.5-flash',
  'gemini-3.5-flash-high': 'gemini-3.5-flash',
  'gemini-3.6-flash-low': 'gemini-3.6-flash',
  'gemini-3.6-flash-medium': 'gemini-3.6-flash',
  'gemini-3.6-flash-high': 'gemini-3.6-flash',
  'gemini-3.7-flash-low': 'gemini-3.7-flash',
  'gemini-3.7-flash-medium': 'gemini-3.7-flash',
  'gemini-3.7-flash-high': 'gemini-3.7-flash',
  'gemini-3.8-flash-low': 'gemini-3.8-flash',
  'gemini-3.8-flash-medium': 'gemini-3.8-flash',
  'gemini-3.8-flash-high': 'gemini-3.8-flash',
  // Historical parsing does not authorize serving: admission rejects retired routes.
  'gemini-claude-opus-4-6-thinking-low': 'claude-opus-4-6-thinking',
  'gemini-claude-opus-4-6-thinking-medium': 'claude-opus-4-6-thinking',
  'gemini-claude-opus-4-6-thinking-high': 'claude-opus-4-6-thinking',
  'gemini-claude-sonnet-4-6-thinking-low': 'claude-sonnet-4-6',
  'gemini-claude-sonnet-4-6-thinking-medium': 'claude-sonnet-4-6',
  'gemini-claude-sonnet-4-6-thinking-high': 'claude-sonnet-4-6',
  'gemini-claude-sonnet-4-6': 'claude-sonnet-4-6',
  'claude-sonnet-4-6-thinking': 'claude-sonnet-4-6',
  'claude-sonnet-4-6-thinking-low': 'claude-sonnet-4-6',
  'claude-sonnet-4-6-thinking-medium': 'claude-sonnet-4-6',
  'claude-sonnet-4-6-thinking-high': 'claude-sonnet-4-6',
  'gpt-oss-120b': 'gpt-oss-120b-medium',
}

// Preserve old transcript effort mappings; admission rejects these retired routes.
const GEMINI_35_FLASH_ROUTES: GeminiFlashRouteMetadata = {
  antigravity: {
    defaultModel: 'gemini-3-flash-agent',
    byTier: {
      low: 'gemini-3.5-flash-extra-low',
      medium: 'gemini-3.5-flash-low',
      high: 'gemini-3-flash-agent',
    },
  },
}

const GEMINI_36_FLASH_ROUTES: AntigravityTieredRouteMetadata = {
  defaultModel: 'gemini-3.6-flash-medium',
  byTier: {
    low: 'gemini-3.6-flash-low',
    medium: 'gemini-3.6-flash-medium',
    high: 'gemini-3.6-flash-high',
  },
}

const GEMINI_37_FLASH_ROUTES: AntigravityTieredRouteMetadata = {
  defaultModel: 'gemini-3.7-flash-medium',
  byTier: {
    low: 'gemini-3.7-flash-low',
    medium: 'gemini-3.7-flash-medium',
    high: 'gemini-3.7-flash-high',
  },
}

const GEMINI_38_FLASH_ROUTES: AntigravityTieredRouteMetadata = {
  defaultModel: 'gemini-3.8-flash-medium',
  byTier: {
    low: 'gemini-3.8-flash-low',
    medium: 'gemini-3.8-flash-medium',
    high: 'gemini-3.8-flash-high',
  },
}

const QUOTA_GROUP_BY_MODEL_ID: Record<string, ModelQuotaGroup> = {
  'claude-opus-4-6-thinking': 'non-gemini',
  'claude-opus-4-6': 'non-gemini',
  'claude-sonnet-4-6-thinking': 'non-gemini',
  'claude-sonnet-4-6': 'non-gemini',
  'gemini-pro-agent': 'gemini',
  'gemini-3.1-pro': 'gemini',
  'gemini-3.1-pro-low': 'gemini',
  'gemini-3.1-pro-high': 'gemini',
  'gemini-3-flash': 'gemini',
  'gemini-3.6-flash-low': 'gemini',
  'gemini-3.6-flash-medium': 'gemini',
  'gemini-3.6-flash-high': 'gemini',
  'gemini-3.6-flash-tiered': 'gemini',
  'gemini-3.7-flash-low': 'gemini',
  'gemini-3.7-flash-medium': 'gemini',
  'gemini-3.7-flash-high': 'gemini',
  'gemini-3.7-flash-tiered': 'gemini',
  'gemini-3.8-flash-low': 'gemini',
  'gemini-3.8-flash-medium': 'gemini',
  'gemini-3.8-flash-high': 'gemini',
  'gemini-3.8-flash-tiered': 'gemini',
  'gpt-oss-120b': 'non-gemini',
  'gpt-oss-120b-medium': 'non-gemini',
}

const ANTIGRAVITY_OPENCODE_MODEL_IDS = [
  'antigravity-gemini-4-carbon',
  'antigravity-gemini-4-hydrogen',
  'antigravity-gemini-4-neon',
  'antigravity-gemini-helium',
  'antigravity-claude-sonnet-5-5',
  'antigravity-claude-opus-5-5',
] as const

function pickModelDefinitions(
  ids: readonly string[],
): OpencodeModelDefinitions {
  return Object.fromEntries(ids.map((id) => [id, ALL_MODEL_DEFINITIONS[id]!]))
}

export const OPENCODE_MODEL_DEFINITIONS = pickModelDefinitions(
  ANTIGRAVITY_OPENCODE_MODEL_IDS,
)

export function getPublicModelDefinitions(): OpencodeModelDefinitions {
  return OPENCODE_MODEL_DEFINITIONS
}

export function getAntigravityOpencodeModelIds(): string[] {
  return [...ANTIGRAVITY_OPENCODE_MODEL_IDS]
}

export function getResolverAliasMap(): Record<string, string> {
  return RESOLVER_ALIASES
}

export function getGemini35FlashAntigravityModel(tier?: ThinkingTier): string {
  if (!tier) {
    return GEMINI_35_FLASH_ROUTES.antigravity.defaultModel
  }
  return (
    GEMINI_35_FLASH_ROUTES.antigravity.byTier[tier] ??
    GEMINI_35_FLASH_ROUTES.antigravity.defaultModel
  )
}

function getTieredAntigravityModel(
  routes: AntigravityTieredRouteMetadata,
  tier?: ThinkingTier,
): string {
  return tier
    ? (routes.byTier[tier] ?? routes.defaultModel)
    : routes.defaultModel
}

export function getGemini36FlashAntigravityModel(tier?: ThinkingTier): string {
  return getTieredAntigravityModel(GEMINI_36_FLASH_ROUTES, tier)
}

export function getGemini37FlashAntigravityModel(tier?: ThinkingTier): string {
  return getTieredAntigravityModel(GEMINI_37_FLASH_ROUTES, tier)
}

export function getGemini38FlashAntigravityModel(tier?: ThinkingTier): string {
  return getTieredAntigravityModel(GEMINI_38_FLASH_ROUTES, tier)
}

export function getQuotaGroupForModel(
  modelId: string,
  hasArgonPool = false,
): ModelQuotaGroup | undefined {
  const normalized = modelId.toLowerCase()
  // Neon and the other Gemini 4 routes share quota in the CLI catalog.
  if (supportsGeminiXHigh(normalized)) return 'gemini'
  // Carbon counts against the Gemini pool until a Carbon quota bucket is observed.
  if (isGeminiCarbonModel(normalized)) return 'gemini'
  // Argon per-model quota is retained separately: the model alone does not
  // identify an Argon weekly pool, so without evidence that this account
  // reports one the model stays ungrouped and callers fall back to the
  // ordinary Gemini pool (see the fixture README).
  if (isGeminiArgonModel(normalized))
    return hasArgonPool ? 'gemini-argon' : undefined
  return (
    QUOTA_GROUP_BY_MODEL_ID[normalized] ??
    // Check Claude / GPT-OSS substrings BEFORE the `gemini` substring so
    // a `gemini-claude-*` alias (which is a Claude route exposed under
    // a `gemini-` namespace) attributes to the non-gemini pool rather
    // than the gemini pool. Substring matching is required because the
    // alias IDs start with `gemini-` but contain `claude`.
    (normalized.includes('claude') || normalized.includes('gpt-oss')
      ? 'non-gemini'
      : normalized.startsWith('gemini') || normalized.startsWith('tab_')
        ? 'gemini'
        : undefined)
  )
}

/** Recognize Argon selectors so family-specific wire and quota policy is consistent. */
export function isGeminiArgonModel(model: string): boolean {
  return /^(?:antigravity-)?gemini-4-argon(?:-(?:low|medium|high))?$/.test(
    model.toLowerCase(),
  )
}

/** Recognize Carbon selectors without assigning an unobserved quota pool. */
export function isGeminiCarbonModel(model: string): boolean {
  return /^(?:antigravity-)?gemini-4-carbon(?:-(?:low|medium|high))?$/.test(
    model.toLowerCase(),
  )
}

/** Recognize only Hydrogen's public selector and four observed server routes. */
export function isGeminiHydrogenModel(model: string): boolean {
  return /^(?:antigravity-)?gemini-4-hydrogen(?:-(?:low|medium|high|xhigh))?$/.test(
    model.toLowerCase(),
  )
}

export function getGeminiHydrogenAntigravityModel(tier?: ThinkingTier): string {
  return getTieredAntigravityModel(
    {
      defaultModel: 'gemini-4-hydrogen-high',
      byTier: {
        low: 'gemini-4-hydrogen-low',
        medium: 'gemini-4-hydrogen-medium',
        high: 'gemini-4-hydrogen-high',
        xhigh: 'gemini-4-hydrogen-xhigh',
      },
    },
    tier,
  )
}

export function isGeminiNeonModel(model: string): boolean {
  return /^(?:antigravity-)?gemini-4-neon(?:-(?:low|medium|high|xhigh))?$/i.test(
    model,
  )
}

export function supportsGeminiXHigh(model: string): boolean {
  return (
    isGeminiHydrogenModel(model) ||
    isGeminiNeonModel(model) ||
    /^(?:antigravity-)?gemini-helium(?:-(?:low|medium|high|xhigh))?$/i.test(
      model,
    )
  )
}

export function getGeminiNeonAntigravityModel(tier?: ThinkingTier): string {
  return getTieredAntigravityModel(
    {
      defaultModel: 'gemini-4-neon-high',
      byTier: {
        low: 'gemini-4-neon-low',
        medium: 'gemini-4-neon-medium',
        high: 'gemini-4-neon-high',
        xhigh: 'gemini-4-neon-xhigh',
      },
    },
    tier,
  )
}

export function getGeminiCarbonAntigravityModel(tier?: ThinkingTier): string {
  return getTieredAntigravityModel(
    {
      defaultModel: 'gemini-4-carbon-medium',
      byTier: {
        low: 'gemini-4-carbon-low',
        medium: 'gemini-4-carbon-medium',
        high: 'gemini-4-carbon-high',
      },
    },
    tier,
  )
}

export function getGeminiArgonAntigravityModel(tier?: ThinkingTier): string {
  return getTieredAntigravityModel(
    {
      defaultModel: 'gemini-4-argon-medium',
      byTier: {
        low: 'gemini-4-argon-low',
        medium: 'gemini-4-argon-medium',
        high: 'gemini-4-argon-high',
      },
    },
    tier,
  )
}

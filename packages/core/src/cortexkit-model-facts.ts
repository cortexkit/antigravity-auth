import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import {
  getPublicModelDefinitions,
  type OpencodeModelDefinition,
  type OpencodeModelDefinitions,
} from './model-registry.ts'
import { resolveModelWithTier } from './transform/model-resolver.ts'

type Facts = Record<string, unknown>
type Catalog = ReadonlyMap<string, Facts>

function record(value: unknown): Facts | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value))
    return value as Facts
}

function fallback(
  reason: 'unreadable' | 'invalid-json' | 'unsupported-schema',
) {
  console.warn(`[antigravity.model-facts] ${reason}`)
  return null
}

function readCatalog(path: string): Catalog | null {
  if (!isAbsolute(path)) return fallback('unreadable')
  let contents: string
  try {
    contents = readFileSync(path, 'utf8')
  } catch {
    return fallback('unreadable')
  }

  let file: Facts | undefined
  try {
    file = record(JSON.parse(contents))
  } catch {
    return fallback('invalid-json')
  }
  if (file?.schema !== 1) return fallback('unsupported-schema')

  const models = record(file.models)
  const signIn = record(record(file.sign_ins)?.antigravity)
  const catalog = new Map<string, Facts>()
  for (const [id, row] of Object.entries(signIn ?? {})) {
    const plane = record(row)
    if (!plane) continue
    const base = record(models?.[id])
    catalog.set(id, {
      ...base,
      ...plane,
      limit: { ...record(base?.limit), ...record(plane.limit) },
    })
  }
  return catalog
}

// Host plugin reloads share the same catalog snapshot, including a failed read.
const cacheKey = Symbol.for('cortexkit.antigravity-auth.model-facts.v1')
const processCache = globalThis as typeof globalThis & {
  [cacheKey]?: Catalog | null
}

function tokenLimit(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : fallback
}

function offeredVariants(model: OpencodeModelDefinition, options: unknown) {
  if (!model.variants || !Array.isArray(options)) return model.variants
  const offered = Object.fromEntries(
    Object.entries(model.variants).filter(
      ([id, variant]) => variant.disabled !== true && options.includes(id),
    ),
  )
  // Neither host's registration has a per-model default, so reasoning_default
  // from the file is ignored. Don't publish a list that omits the native default.
  const nativeDefault = resolveModelWithTier(model.id).tier
  return nativeDefault && offered[nativeDefault] ? offered : model.variants
}

function applyFacts(model: OpencodeModelDefinition, facts: Facts) {
  const limit = record(facts.limit)
  // The Catalog's audio and video come from the Gemini API row and haven't
  // been checked on Antigravity's route. Keep our text, image and PDF list.
  return {
    ...model,
    name: typeof facts.name === 'string' ? facts.name : model.name,
    limit: {
      context: tokenLimit(limit?.context, model.limit.context),
      output: tokenLimit(limit?.output, model.limit.output),
    },
    variants: offeredVariants(model, facts.reasoning_options),
  }
}

/** Model registration only. Requests and OpenCode 1 keep the native table. */
export function getHostedPublicModelDefinitions(): OpencodeModelDefinitions {
  const models = getPublicModelDefinitions()
  const path = process.env.CORTEXKIT_MODEL_FACTS
  if (!path) return models
  if (processCache[cacheKey] === undefined)
    processCache[cacheKey] = readCatalog(path)
  const catalog = processCache[cacheKey]
  if (!catalog) return models
  return Object.fromEntries(
    Object.entries(models).map(([id, model]) => {
      const facts = catalog.get(`google/${id}`)
      return [id, facts ? applyFacts(model, facts) : model]
    }),
  )
}

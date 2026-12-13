import { expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getPublicModelDefinitions } from '@cortexkit/antigravity-auth-core'
import type { Model } from '@opencode/plugin'
import { runCommand } from '../../../../../test/support/run-command.ts'
import fixture from '../../../../core/src/__fixtures__/cortexkit-model-facts.json'
import { applyAntigravityProviderCatalog } from '../../plugin/catalog.ts'
import { gaCatalogModels, toGaModelInfo } from './index.ts'

const carbon = 'antigravity-gemini-4-carbon'
const hydrogen = 'antigravity-gemini-4-hydrogen'
const neon = 'antigravity-gemini-4-neon'
const sonnet = 'antigravity-claude-sonnet-5-5'
const opus = 'antigravity-claude-opus-5-5'
const carbonKey = `google/${carbon}` as const
const neonKey = `google/${neon}` as const
const extraKey = 'google/antigravity-not-served'

function openCode1Records() {
  const config = {}
  applyAntigravityProviderCatalog(config, 'google')
  return JSON.stringify(config)
}

it('overlays hosted OpenCode 2 model records and leaves standalone and OpenCode 1 records byte-identical', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antigravity-model-facts-'))
  const path = join(directory, 'model-facts.json')
  const previous = process.env.CORTEXKIT_MODEL_FACTS
  try {
    delete process.env.CORTEXKIT_MODEL_FACTS
    const native = gaCatalogModels()
    const legacy = Object.entries(getPublicModelDefinitions()).map(
      ([id, model]) => [id, toGaModelInfo(id, model)],
    )
    expect(JSON.stringify([...native])).toBe(JSON.stringify(legacy))
    const openCode1 = openCode1Records()
    process.env.CORTEXKIT_MODEL_FACTS = ''
    expect(JSON.stringify([...gaCatalogModels()])).toBe(JSON.stringify(legacy))
    expect(openCode1Records()).toBe(openCode1)

    const models = {
      ...fixture.models,
      [carbonKey]: {
        ...fixture.models[carbonKey],
        limit: { context: 999999, output: 64000 },
        reasoning_options: ['medium', 'high', 'xhigh'],
      },
      [`google/${hydrogen}`]: { reasoning_options: ['low', 'xhigh'] },
      [`google/${sonnet}`]: { reasoning_options: ['xhigh'] },
      [`google/${opus}`]: { name: 'Not available on Antigravity' },
      [extraKey]: fixture.models[carbonKey],
    }
    const { [`google/${opus}`]: _opus, ...signIn } =
      fixture.sign_ins.antigravity
    await writeFile(
      path,
      JSON.stringify({
        ...fixture,
        models,
        sign_ins: {
          antigravity: {
            ...signIn,
            [carbonKey]: {
              name: 'Catalog Carbon on Antigravity',
              limit: { output: 60000 },
              reasoning_default: 'high',
            },
            [extraKey]: {},
          },
        },
      }),
    )
    process.env.CORTEXKIT_MODEL_FACTS = path

    const hosted = gaCatalogModels()
    expect(JSON.stringify(hosted.get(carbon))).toBe(
      JSON.stringify({
        ...native.get(carbon)!,
        name: 'Catalog Carbon on Antigravity',
        limit: { context: 999999, output: 60000 },
        variants: [{ id: 'medium' }, { id: 'high' }],
      }),
    )
    expect([...hosted.keys()]).toEqual([...native.keys()])
    for (const id of [hydrogen, sonnet, opus])
      expect(hosted.get(id)).toEqual(native.get(id))
    expect(openCode1Records()).toBe(openCode1)
  } finally {
    if (previous === undefined) delete process.env.CORTEXKIT_MODEL_FACTS
    else process.env.CORTEXKIT_MODEL_FACTS = previous
    await rm(directory, { recursive: true, force: true })
  }
})

async function readVariantRecords(): Promise<{
  native: Record<string, Model.Info>
  hosted: Record<string, Model.Info>
}> {
  const directory = await mkdtemp(join(tmpdir(), 'antigravity-model-facts-'))
  const path = join(directory, 'model-facts.json')
  try {
    const { [carbonKey]: _carbon, ...antigravity } =
      fixture.sign_ins.antigravity
    await writeFile(
      path,
      JSON.stringify({
        ...fixture,
        models: {
          ...fixture.models,
          [neonKey]: {
            ...fixture.models[neonKey],
            reasoning_options: ['medium', 'high', 'xhigh', 'max'],
          },
          [carbonKey]: {
            ...fixture.models[carbonKey],
            name: 'Carbon outside the Antigravity sign-in',
            limit: { context: 999999, output: 60000 },
            reasoning_options: ['medium'],
          },
        },
        sign_ins: { antigravity },
      }),
    )
    // Each child gets a fresh Catalog cache, independent of other tests.
    const result = await runCommand(
      [
        process.execPath,
        '-e',
        `import { gaCatalogModels } from './index.ts';
         const path = process.env.CORTEXKIT_MODEL_FACTS;
         delete process.env.CORTEXKIT_MODEL_FACTS;
         const native = Object.fromEntries(gaCatalogModels());
         process.env.CORTEXKIT_MODEL_FACTS = path;
         const hosted = Object.fromEntries(gaCatalogModels());
         console.log(JSON.stringify({ native, hosted }));`,
      ],
      {
        cwd: import.meta.dir,
        env: { ...process.env, CORTEXKIT_MODEL_FACTS: path },
        deadlineMs: 3000,
      },
    )
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    return JSON.parse(result.stdout)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

it('drops unsupported max from the hosted Neon variants', async () => {
  const { hosted } = await readVariantRecords()
  expect(hosted[neon]?.variants.map(({ id }): string => id)).toEqual([
    'medium',
    'high',
    'xhigh',
  ])
})

it('keeps the complete native Carbon record when the Antigravity sign-in omits it', async () => {
  const { native, hosted } = await readVariantRecords()
  expect(hosted[carbon]).toMatchObject({
    limit: { context: 1048576, output: 65536 },
    variants: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }],
  })
  expect(JSON.stringify(hosted[carbon])).toBe(JSON.stringify(native[carbon]))
})

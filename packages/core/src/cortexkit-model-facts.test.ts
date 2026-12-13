import { expect, it } from 'bun:test'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCommand } from '../../../test/support/run-command.ts'
import fixture from './__fixtures__/cortexkit-model-facts.json'
import { getHostedPublicModelDefinitions } from './cortexkit-model-facts.ts'
import { getPublicModelDefinitions } from './model-registry.ts'
import { resolveModelWithTier } from './transform/model-resolver.ts'

it('uses the live Catalog efforts without dropping any native default, and reads only once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'antigravity-model-facts-'))
  const path = join(directory, 'model-facts.json')
  const previous = process.env.CORTEXKIT_MODEL_FACTS
  try {
    await copyFile(
      join(import.meta.dir, '__fixtures__/cortexkit-model-facts.json'),
      path,
    )
    process.env.CORTEXKIT_MODEL_FACTS = path
    const models = getHostedPublicModelDefinitions()
    for (const [id, model] of Object.entries(models)) {
      const { reasoning_options } =
        fixture.models[`google/${id}` as keyof typeof fixture.models]
      expect(reasoning_options).toContain(resolveModelWithTier(id).tier!)
      expect(Object.keys(model.variants!)).toEqual(reasoning_options)
      expect(model.modalities.input).toEqual(['text', 'image', 'pdf'])
    }
    const neon = models['antigravity-gemini-4-neon']!
    expect(neon.limit).toEqual({ context: 524288, output: 65536 })
    expect(Object.keys(neon.variants!)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ])
    expect(resolveModelWithTier(neon.id)).toMatchObject({
      actualModel: 'gemini-4-neon-high',
      thinkingLevel: 'high',
    })
    expect(
      Object.keys(models['antigravity-gemini-4-carbon']!.variants!),
    ).toEqual(['low', 'medium', 'high'])

    await writeFile(path, 'not JSON anymore')
    expect(getHostedPublicModelDefinitions()).toEqual(models)
  } finally {
    if (previous === undefined) delete process.env.CORTEXKIT_MODEL_FACTS
    else process.env.CORTEXKIT_MODEL_FACTS = previous
    await rm(directory, { recursive: true, force: true })
  }
})

it.each([
  ['unreadable', undefined],
  ['invalid-json', '{ "private": "invalid'],
  ['unsupported-schema', '{ "schema": 2, "private": "contents" }'],
])('uses the native catalog and logs only one %s reason per process', async (reason, contents) => {
  const directory = await mkdtemp(join(tmpdir(), 'antigravity-model-facts-'))
  const path = join(directory, 'model-facts.json')
  try {
    if (contents !== undefined) await writeFile(path, contents)
    const result = await runCommand(
      [
        process.execPath,
        '-e',
        `import { getHostedPublicModelDefinitions as models } from './cortexkit-model-facts.ts';
         console.log(JSON.stringify(models()));
         console.log(JSON.stringify(models()));`,
      ],
      {
        cwd: import.meta.dir,
        env: { ...process.env, CORTEXKIT_MODEL_FACTS: path },
        deadlineMs: 3000,
      },
    )
    expect(result.exitCode).toBe(0)
    const expected = JSON.stringify(getPublicModelDefinitions())
    expect(result.stdout).toBe(`${expected}\n${expected}\n`)
    expect(result.stderr).toBe(`[antigravity.model-facts] ${reason}\n`)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

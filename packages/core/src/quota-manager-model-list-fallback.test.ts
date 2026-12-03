import { expect, it } from 'bun:test'
import { aggregateQuota, fetchAvailableModels } from './quota-manager.ts'

it('retries a forbidden project without the project and aggregates only reported quota', async () => {
  const resetTime = '2099-01-01T06:00:00Z'
  const models = {
    'gemini-3.1-pro-low': { quotaInfo: { remainingFraction: 0.5, resetTime } },
    'gemini-3.5-flash-low': { displayName: 'Gemini Flash' },
  }
  const bodies: unknown[] = []
  const result = await fetchAvailableModels({
    accessToken: 'fixture',
    projectId: 'fixture-project',
    endpoints: ['https://quota.invalid'],
    userAgent: 'test',
    fetchVia: async (_url, options) => {
      const body = JSON.parse(String(options.body))
      bodies.push(body)
      return 'project' in body
        ? new Response('forbidden', { status: 403 })
        : Response.json({ models })
    },
  })

  expect(bodies).toEqual([{ project: 'fixture-project' }, {}])
  expect(result.models).toEqual(models)
  expect(aggregateQuota(result.models).groups.gemini).toEqual({
    remainingFraction: 0.5,
    resetTime,
    modelCount: 2,
  })
})

it('does not retry without a project after a model-list 500', async () => {
  const bodies: unknown[] = []
  await expect(
    fetchAvailableModels({
      accessToken: 'fixture',
      projectId: 'fixture-project',
      endpoints: ['https://quota.invalid'],
      userAgent: 'test',
      fetchVia: async (_url, options) => {
        bodies.push(JSON.parse(String(options.body)))
        return new Response('server error', { status: 500 })
      },
    }),
  ).rejects.toThrow('fetchAvailableModels 500')

  expect(bodies).toEqual([{ project: 'fixture-project' }])
})

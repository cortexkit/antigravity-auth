import { expect, mock } from 'bun:test'
import { EngineRefusalError } from '@cortexkit/antigravity-auth-core/engine'
import { lifetimeHooks } from '../../../../test/fixtures/lifetime-hooks.ts'
import type { AccountAccessService } from './account-access'
import { DEFAULT_CONFIG } from './config'
import type { PluginLifecycle } from './lifecycle'
import { createOAuthMethods } from './oauth-methods'
import type { OAuthListener } from './server'

const { it } = lifetimeHooks()

async function expectListenerClosed(
  stage: 'authorize' | 'browser',
  closeFails = false,
) {
  const refusal = new EngineRefusalError('authority_changed')
  const close = mock(async () => {
    if (closeFails) throw new Error('Listener close failed')
  })
  const openBrowser = mock(async () => {
    throw refusal
  })
  const listener: OAuthListener = {
    waitForCallback: mock(async () => {
      throw new Error('Unexpected callback wait')
    }),
    close,
  }
  const startListener = mock(async () => listener)
  const lifecycle: PluginLifecycle = {
    isClosing: () => false,
    getAccountManager: () => null,
    replaceAccountRuntime: mock(async () => true),
    register: mock(() => {}),
    dispose: mock(async () => {}),
  }
  const accountAccess: AccountAccessService = {
    loadAccounts: mock(async () => null),
    mutateAccounts: mock(async () => {
      throw new Error('Unexpected account mutation')
    }),
    clearAccounts: mock(async () => {}),
    persistAccountPool: mock(async () => {}),
    verifyAccount: mock(async () => ({ status: 'ok' as const, message: 'ok' })),
    applyVerificationResult: mock(async () => {}),
    clearAccessBlocks: mock(async () => ({
      changed: false,
      wasAccessBlocked: false,
    })),
    selectAccount: mock(async () => undefined),
    openVerificationUrl: mock(async () => false),
    source: mock(async () => 'pool-file' as const),
    repositoryAccess: mock(() => {
      throw new Error('Unexpected repository access')
    }),
  }
  const methods = createOAuthMethods({
    client: { tui: { showToast: mock(async () => {}) } } as never,
    providerId: 'google',
    config: DEFAULT_CONFIG,
    lifecycle,
    accountAccess,
    dependencies: {
      authorize: mock(async () => {
        if (stage === 'authorize') throw refusal
        return {
          url: 'https://example.com/oauth?state=state',
          verifier: 'verifier',
          projectId: '',
        }
      }),
      startListener,
      openBrowser,
      isHeadless: () => false,
      shouldSkipLocalServer: () => false,
    },
  })

  await expect(methods[0]?.authorize?.()).rejects.toBe(refusal)
  expect(startListener).toHaveBeenCalledTimes(1)
  expect(close).toHaveBeenCalledTimes(1)
  expect(openBrowser).toHaveBeenCalledTimes(stage === 'browser' ? 1 : 0)
}

it('closes the local listener when browser authorization is refused', async () => {
  await expectListenerClosed('authorize')
})

it('closes the local listener when opening the browser rejects', async () => {
  await expectListenerClosed('browser')
})

it('preserves the authorization refusal when closing the listener fails', async () => {
  await expectListenerClosed('authorize', true)
})

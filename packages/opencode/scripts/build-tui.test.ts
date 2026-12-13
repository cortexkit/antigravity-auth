import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import {
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build as bundle } from 'esbuild'
import ts from 'typescript'
import {
  buildPhase,
  buildPhaseNote,
  withBuildPhaseClock,
} from '../../../scripts/build-phase-clock.ts'
import {
  runBuildTestChild,
  UnreapedBuildTestChild,
} from '../../../scripts/build-test-child.ts'
import {
  auditGraph,
  BUNDLE_EXTERNALS,
  buildLibrary,
  buildTui,
  buildTuiRoots,
  checkGaGraph,
  checkMetafile,
  GA_TUI_ROOT,
  inventory,
  PACKAGE_ROOT,
  TUI_ROOTS,
  verifyPrerequisites,
  verifySelectors,
} from './build-tui'
import { sha256 } from './embed-common-auth'
import { runCommand } from './run-command'
import { inspectPack, pack } from './smoke-tui-pack-install'

const repo = resolve(PACKAGE_ROOT, '../..')
const setupProbe = process.env.AGY_BUILD_SETUP_PROBE === '1'
const setupEvents: string[] = []
let setupLive = false
let setup: Promise<void> | undefined
let canRemove = true
let owned: string
let product: string
let serial = 0
async function fixture(full = false) {
  const root = join(owned, `package-${serial++}`)
  await buildPhase('fixture.mkdir src', () =>
    mkdir(join(root, 'src'), { recursive: true }),
  )
  const pkg = JSON.parse(
    await buildPhase('fixture.readFile manifest', () =>
      readFile(join(PACKAGE_ROOT, 'package.json'), 'utf8'),
    ),
  )
  if (full) {
    for (const name of await buildPhase('fixture.readdir src', () =>
      readdir(join(PACKAGE_ROOT, 'src')),
    )) {
      if (
        ['tui-raw', 'tui-compiled', 'tui-ga-raw', 'tui-ga-compiled'].includes(
          name,
        )
      )
        continue
      await buildPhase(`fixture.cp src/${name}`, () =>
        cp(join(PACKAGE_ROOT, 'src', name), join(root, 'src', name), {
          recursive: true,
        }),
      )
    }
    for (const name of [
      'index.ts',
      'tsconfig.json',
      'tsconfig.build.json',
      'README.md',
      'LICENSE',
    ])
      await buildPhase(`fixture.cp ${name}`, () =>
        cp(join(PACKAGE_ROOT, name), join(root, name)),
      )
    const config = ts.readConfigFile(
      join(root, 'tsconfig.json'),
      ts.sys.readFile,
    ).config
    // The copied package config needs the real @types/bun and @types/node declarations.
    // This nested fixture has no ambient-types install, so use their installed worktree copies.
    config.compilerOptions.typeRoots = [join(repo, 'node_modules/@types')]
    await buildPhase('fixture.writeFile tsconfig', () =>
      writeFile(join(root, 'tsconfig.json'), JSON.stringify(config)),
    )
  } else
    await buildPhase('fixture.writeFile entry', () =>
      writeFile(
        join(root, 'src/tui.tsx'),
        'export default { id: "owned", tui: () => <text>owned</text> }\n',
      ),
    )
  await buildPhase('fixture.writeFile manifest', () =>
    writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'owned-tui-build',
        version: '1.0.0',
        type: 'module',
        files: pkg.files,
      }),
    ),
  )
  return root
}
async function hashes(root: string, tree: string) {
  return Promise.all(
    (
      await buildPhase(`hashes.inventory ${tree}`, () =>
        inventory(join(root, tree)),
      )
    ).map(async (path) => [
      path,
      sha256(
        await buildPhase(`hashes.readFile ${tree}/${path}`, () =>
          readFile(join(root, tree, path)),
        ),
      ),
    ]),
  )
}
beforeAll(
  () => {
    const deadline = performance.now() + 120000
    setup = withBuildPhaseClock('build.beforeAll', 120000, async () => {
      if (setupProbe) {
        mkdirSync(join(PACKAGE_ROOT, 'src/tui-raw'), { recursive: true })
        owned = mkdtempSync(join(PACKAGE_ROOT, 'src/tui-raw/.checks-'))
        product = owned
        writeFileSync(join(product, 'audit.ts'), 'export const value = 1\n')
        setupLive = true
        try {
          // Hold the last audit read past Bun's hook deadline, not past teardown.
          await new Promise<void>((release) => {
            setTimeout(async () => {
              setupEvents.push(
                await lstat(product).then(
                  () => 'release-present',
                  () => 'release-missing',
                ),
              )
              release()
            }, 200)
          })
          await auditGraph(join(product, 'audit.ts'))
          setupEvents.push('audit-drained')
        } finally {
          setupLive = false
        }
        return
      }
      await buildPhase('beforeAll.mkdir fixture parent', () =>
        mkdir(join(PACKAGE_ROOT, 'src/tui-raw'), { recursive: true }),
      )
      owned = await buildPhase('beforeAll.mkdtemp', () =>
        mkdtemp(join(PACKAGE_ROOT, 'src/tui-raw/.checks-')),
      )
      await buildPhase('beforeAll.verifyPrerequisites', () =>
        verifyPrerequisites(),
      )
      product = await buildPhase('beforeAll.fixture full', () => fixture(true))
      try {
        // Keep synchronous compiler waits outside the runner so its deadline can cancel and reap them.
        await buildPhase('beforeAll.buildTuiRoots child', () =>
          runBuildTestChild(
            [
              '-e',
              `import { withBuildPhaseClock } from ${JSON.stringify(import.meta.resolve('../../../scripts/build-phase-clock.ts'))}; import { buildTuiRoots } from ${JSON.stringify(import.meta.resolve('./build-tui.ts'))}; await withBuildPhaseClock('build.setup child', 120000, () => buildTuiRoots({ packageRoot: ${JSON.stringify(product)} }));`,
            ],
            deadline,
          ),
        )
      } catch (error) {
        if (error instanceof UnreapedBuildTestChild) canRemove = false
        throw error
      }
    })
    return setup
  },
  setupProbe ? 100 : 120000,
)
afterAll(async () => {
  await withBuildPhaseClock('build.afterAll', 5000, async () => {
    buildPhaseNote(
      'fixture owner',
      JSON.stringify({ pid: process.pid, fixture: owned?.split('/').pop() }),
    )
    // Bun reports a hook timeout without cancelling its promise; join its final reads before deletion.
    await setup?.catch(() => {})
    buildPhaseNote('afterAll.setup settled', 'setup fulfilled or rejected')
    if (owned && canRemove)
      await buildPhase('afterAll.rm owned', () =>
        rm(owned, { recursive: true, force: true }),
      )
  })
  if (setupProbe)
    console.log(
      `BUILD_SETUP_TEARDOWN ${JSON.stringify({ events: setupEvents, live: setupLive })}`,
    )
})

test.skipIf(!setupProbe)('build.setup_probe', () => {
  throw new Error('the timed-out setup must not run its test body')
})

test('graph.source', async () => {
  const graph = await auditGraph(join(product, 'src/tui.tsx'))
  expect(graph.files.map((path) => relative(product, path))).toContain(
    'src/sidebar-state.ts',
  )
  for (const external of [
    'jsonc-parser',
    '@cortexkit/private-files',
    'xdg-basedir',
    '@cortexkit/antigravity-auth-core/atomic-write',
    '@cortexkit/antigravity-auth-core/file-lock',
  ])
    expect(graph.externals).toContain(external)
  const root = await fixture()
  const entry = join(root, 'src/tui.tsx')
  const refusals = [
    ['import "@cortexkit/antigravity-auth-core"', 'forbidden TUI external'],
    ['import "@cortexkit/common-auth/rpc"', 'forbidden compiler/common edge'],
    ['import "typescript"', 'forbidden compiler/common edge'],
    ['const edge = "./missing"; import(edge)', 'missing relative import'],
    ['import(process.env.EDGE)', 'unresolved variable import'],
    ['export * from "./rpc/rpc-server"', 'forbidden TUI source'],
    ['import "./common-auth-embedded/store/index.js"', 'forbidden TUI source'],
  ]
  await mkdir(join(root, 'src/rpc'), { recursive: true })
  await mkdir(join(root, 'src/common-auth-embedded/store'), { recursive: true })
  await writeFile(
    join(root, 'src/rpc/rpc-server.ts'),
    'export const server = 1',
  )
  await writeFile(
    join(root, 'src/common-auth-embedded/store/index.js'),
    'export const store = 1',
  )
  for (const [code, message] of refusals) {
    await writeFile(entry, `${code}\nexport default {}\n`)
    await expect(auditGraph(entry)).rejects.toThrow(message)
  }
  // Import-shaped comments/ordinary strings are not executable edges.
  await writeFile(
    entry,
    '/* import "./absent" */\nconst note = "import(unknown)"; export default note',
  )
  expect((await auditGraph(entry)).files).toHaveLength(1)
})

for (const [name, tree, entry] of [
  ['graph.raw', 'tui-raw', 'tui.tsx'],
  ['graph.runtime', 'tui-compiled', 'tui.js'],
] as const) {
  test(name, async () => {
    const graph = await auditGraph(join(product, 'src', tree, entry))
    const source = await auditGraph(join(product, 'src/tui.tsx'))
    const map = JSON.parse(
      await readFile(join(product, 'dist/tui-build-map.json'), 'utf8'),
    )
    const variant = tree === 'tui-raw' ? map.raw : map.runtime
    const expected = source.files
      .map((path) => {
        const emitted = variant.files.find(
          (file: { source: string }) => file.source === relative(product, path),
        )
        expect(emitted, `missing emitted source ${path}`).toBeDefined()
        return join(product, emitted.output)
      })
      .sort()
    expect(graph.files).toEqual(expected)
    expect(
      graph.files.every((path) => path.startsWith(join(product, 'src', tree))),
    ).toBe(true)
    expect(graph.files.some((path) => path.endsWith('selector.js'))).toBe(false)
    const path = join(product, 'src', tree, entry)
    const original = await readFile(path)
    try {
      await writeFile(
        path,
        `${original.toString()}\nexport * from "@cortexkit/common-auth/tui-build"\n`,
      )
      await expect(auditGraph(path)).rejects.toThrow(
        'forbidden compiler/common edge',
      )
    } finally {
      await writeFile(path, original)
    }
  })
}

test('graph.tui_client_narrow', async () => {
  const base = join(PACKAGE_ROOT, 'src/common-auth-embedded/rpc')
  const runtime = await auditGraph(join(base, 'client.js'))
  expect(runtime.files.map((path) => relative(base, path))).toEqual([
    '../fs/private-files.js',
    'client.js',
    'port-file.js',
    'rpc-client.js',
  ])
  const types = await auditGraph(join(base, 'client.d.ts'), { types: true })
  expect(types.files.map((path) => relative(base, path))).toEqual([
    'client.d.ts',
    'index.d.ts',
    'notifications.d.ts',
    'port-file.d.ts',
    'rpc-client.d.ts',
    'rpc-server.d.ts',
    'server-registry.d.ts',
  ])
  // OpenCode 1's local TUI RPC client may reach only client-side embedded RPC modules.
  // Server declarations in the separate type graph must not pull in a server runtime barrel.
  const source = await auditGraph(join(product, 'src/tui.tsx'))
  const embedded = source.files.filter((path) =>
    path.includes('/common-auth-embedded/rpc/'),
  )
  if (embedded.length)
    expect(
      embedded.map((path) => path.slice(path.lastIndexOf('/rpc/') + 5)),
    ).toEqual(['client.js', 'port-file.js', 'rpc-client.js'])
})

test('graph.renderer_private_files_external_dynamic_import', async () => {
  const backend = '@cortexkit/private-files'
  for (const tree of ['src/tui-raw', 'src/tui-compiled']) {
    // The emitted selector.js chooses a raw or compiled TUI entry at runtime.
    // Audit that entry directly so its lazy Windows backend is also inspected.
    const entryGraph = await auditGraph(
      join(product, tree, tree.endsWith('raw') ? 'tui.tsx' : 'tui.js'),
    )
    expect(entryGraph.externals).toContain(backend)
    expect(
      entryGraph.files.some((path) =>
        path.includes('/node_modules/@cortexkit/private-files/'),
      ),
    ).toBe(false)
    let occurrences = 0
    for (const path of await inventory(join(product, tree))) {
      const code = await readFile(join(product, tree, path), 'utf8')
      const source = ts.createSourceFile(
        path,
        code,
        ts.ScriptTarget.Latest,
        true,
      )
      function visit(node: ts.Node) {
        if (ts.isStringLiteralLike(node) && node.text === backend) {
          occurrences++
          expect(ts.isCallExpression(node.parent)).toBe(true)
          if (ts.isCallExpression(node.parent)) {
            expect(node.parent.expression.kind).toBe(
              ts.SyntaxKind.ImportKeyword,
            )
            expect(node.parent.arguments.length).toBe(1)
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }
    expect(occurrences).toBe(1)
  }
})

test('graph.routing_accessor_server_only', async () => {
  const accessor = join(
    PACKAGE_ROOT,
    'src/common-auth-embedded/routing-accessor/index.js',
  )
  const serverFiles = [
    'routing-accessor/cache-policy.js',
    'routing-accessor/handle.js',
    'routing-accessor/index.js',
  ].map((path) => join(PACKAGE_ROOT, 'src/common-auth-embedded', path))
  expect((await auditGraph(accessor, { tui: false })).files).toEqual(
    serverFiles,
  )
  const library = await auditGraph(join(PACKAGE_ROOT, 'index.ts'), {
    tui: false,
  })
  for (const path of serverFiles) expect(library.files).toContain(path)
  await expect(auditGraph(accessor)).rejects.toThrow('forbidden TUI source')
  for (const root of TUI_ROOTS) {
    const graph = await auditGraph(join(PACKAGE_ROOT, root.entry))
    for (const path of serverFiles) expect(graph.files).not.toContain(path)
  }
})

test('graph.claustrum_client_options_server_only', async () => {
  const options = join(
    PACKAGE_ROOT,
    'src/common-auth-embedded/claustrum/client-options.js',
  )
  const library = await auditGraph(join(PACKAGE_ROOT, 'index.ts'), {
    tui: false,
  })
  expect(library.files).toContain(options)
  await expect(auditGraph(options)).rejects.toThrow('forbidden TUI source')
  for (const root of TUI_ROOTS) {
    const graph = await auditGraph(join(PACKAGE_ROOT, root.entry))
    expect(graph.files).not.toContain(options)
  }
})

test('graph.settings_server_library_only', async () => {
  const root = await fixture(true)
  const settings = join(root, 'src/common-auth-embedded/settings/index.js')
  const watcher = join(root, 'src/common-auth-embedded/tui-prefs/watcher.js')
  const graph = await auditGraph(settings, { tui: false })
  expect(graph.files).toContain(settings)
  expect(graph.files).toContain(watcher)
  expect(graph.externals).toContain('jsonc-parser')
  const entry = join(root, 'index.ts')
  const specifier = `./${relative(dirname(entry), settings).replaceAll('\\', '/')}`
  await writeFile(
    entry,
    `${await readFile(entry, 'utf8')}\nimport ${JSON.stringify(specifier)}\n`,
  )
  const admitted = await auditGraph(entry, { tui: false })
  for (const file of graph.files) expect(admitted.files).toContain(file)
})

test('graph.settings_and_watcher_both_renderers_refused', async () => {
  const root = await fixture(true)
  for (const profile of TUI_ROOTS) {
    const entry = join(root, profile.entry)
    const original = await readFile(entry, 'utf8')
    for (const path of ['settings/index.js', 'tui-prefs/watcher.js']) {
      const specifier = `./${relative(
        dirname(entry),
        join(root, 'src/common-auth-embedded', path),
      ).replaceAll('\\', '/')}`
      await writeFile(
        entry,
        `${original}\nimport ${JSON.stringify(specifier)}\n`,
      )
      await expect(auditGraph(entry)).rejects.toThrow('forbidden TUI source')
    }
    await writeFile(
      entry,
      `${original}\nimport '@cortexkit/antigravity-auth-core/common-auth/settings'\n`,
    )
    await expect(auditGraph(entry)).rejects.toThrow('forbidden TUI external')
    await writeFile(entry, original)
  }
})

test('graph.canonical_file_path_library_only', async () => {
  const root = await fixture(true)
  const embedded = join(root, 'src/common-auth-embedded')
  const helper = join(embedded, 'fs/canonical-file-path.js')
  const graph = await auditGraph(helper, { tui: false })
  expect(graph.files).toEqual([helper])
  expect(graph.externals).toEqual(['node:path'])
  for (const entry of ['fs/index.js', 'settings/index.js']) {
    expect(
      (await auditGraph(join(embedded, entry), { tui: false })).files,
    ).toContain(helper)
  }
  expect(
    (await auditGraph(join(embedded, 'tui-prefs/watcher.js'), { tui: false }))
      .files,
  ).not.toContain(helper)
  await expect(auditGraph(helper)).rejects.toThrow('forbidden TUI source')
  for (const profile of TUI_ROOTS) {
    const entry = join(root, profile.entry)
    const specifier = `./${relative(dirname(entry), helper).replaceAll('\\', '/')}`
    await writeFile(
      entry,
      `${await readFile(entry, 'utf8')}\nimport ${JSON.stringify(specifier)}\n`,
    )
    await expect(auditGraph(entry)).rejects.toThrow('forbidden TUI source')
  }
})

test('graph.routing_handle_renderer_refused', async () => {
  const root = await fixture(true)
  // The Claustrum host-mode client (`claustrum/host.js`) and the routing
  // accessors reach credential and routing services, so only the server and
  // library graphs may import them; both renderer roots must refuse them.
  for (const profile of TUI_ROOTS) {
    const entry = join(root, profile.entry)
    const original = await readFile(entry, 'utf8')
    for (const path of [
      'routing-accessor/handle.js',
      'routing-accessor/cache-policy.js',
      'claustrum/host.js',
    ]) {
      const specifier = `./${relative(
        dirname(entry),
        join(root, 'src/common-auth-embedded', path),
      )
        .split('\\')
        .join('/')}`
      await writeFile(
        entry,
        `${original}\nimport ${JSON.stringify(specifier)}\n`,
      )
      await expect(auditGraph(entry)).rejects.toThrow('forbidden TUI source')
    }
    await writeFile(entry, original)
  }
})

test('graph.vault_host_server_library_only', async () => {
  const host = join(PACKAGE_ROOT, 'src/common-auth-embedded/claustrum/host.js')
  expect((await auditGraph(host, { tui: false })).files).toContain(host)
  const library = await auditGraph(join(PACKAGE_ROOT, 'index.ts'), {
    tui: false,
  })
  expect(library.files).toContain(host)
  await expect(auditGraph(host)).rejects.toThrow('forbidden TUI source')
  const helper = join(
    PACKAGE_ROOT,
    'src/common-auth-embedded/util/vault-host.js',
  )
  await expect(auditGraph(helper)).rejects.toThrow('forbidden TUI source')
  for (const root of TUI_ROOTS) {
    const graph = await auditGraph(join(PACKAGE_ROOT, root.entry))
    expect(graph.files).not.toContain(host)
  }
})

test('graph.request_engine_server_library_only', async () => {
  const engine = '@cortexkit/antigravity-auth-core/engine'
  const serverPaths = [
    'src/plugin/request.ts',
    'src/plugin/request-helper-effects.ts',
    'src/plugin/shared/request-executor.ts',
    'src/plugin/shared/engine-routing.ts',
  ].map((path) => join(PACKAGE_ROOT, path))
  const library = await auditGraph(join(PACKAGE_ROOT, 'index.ts'), {
    tui: false,
  })
  expect(library.externals).toContain(engine)
  for (const path of serverPaths) {
    expect(library.files).toContain(path)
    await expect(auditGraph(path)).rejects.toThrow('forbidden TUI source')
  }
  const root = await fixture(true)
  for (const profile of TUI_ROOTS) {
    const renderer = await auditGraph(join(PACKAGE_ROOT, profile.entry))
    expect(renderer.externals).not.toContain(engine)
    for (const path of serverPaths) expect(renderer.files).not.toContain(path)

    const entry = join(root, profile.entry)
    const original = await readFile(entry, 'utf8')
    await writeFile(entry, `${original}\nimport '${engine}'\n`)
    await expect(auditGraph(entry)).rejects.toThrow('forbidden TUI external')
    await writeFile(entry, original)
  }
})

test('graph.server_cli', async () => {
  const manifest = JSON.parse(
    await readFile(join(PACKAGE_ROOT, 'package.json'), 'utf8'),
  )
  expect(manifest.scripts.build).toContain(
    '--external:@cortexkit/private-files',
  )
  for (const entry of ['index.ts', 'src/cli.ts', 'src/server.ts']) {
    if (entry !== 'src/server.ts')
      await auditGraph(join(PACKAGE_ROOT, entry), { tui: false })
    const result = await bundle({
      absWorkingDir: PACKAGE_ROOT,
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'esm',
      external: BUNDLE_EXTERNALS,
      write: false,
      metafile: true,
    })
    checkMetafile(result.metafile!)
    const privateEdges = Object.values(result.metafile!.outputs).flatMap(
      (output) =>
        output.imports.filter(
          (edge) => edge.path === '@cortexkit/private-files',
        ),
    )
    expect(privateEdges.length).toBeGreaterThan(0)
    expect(
      privateEdges.every(
        (edge) => edge.external && edge.kind === 'dynamic-import',
      ),
    ).toBe(true)
    expect(
      Object.keys(result.metafile!.inputs).some((path) =>
        /tui-(?:ga-)?(raw|compiled)/.test(path),
      ),
    ).toBe(false)
  }
  expect(() =>
    checkMetafile({
      inputs: { 'tools/common-auth-build/tool.js': {} },
      outputs: {},
    }),
  ).toThrow('forbidden bundled input')
  expect(() =>
    checkMetafile({
      inputs: { 'node_modules/@cortexkit/private-files/dist/index.js': {} },
      outputs: {},
    }),
  ).toThrow('forbidden bundled input')
  expect(() =>
    checkMetafile({
      inputs: {},
      outputs: {
        'cli.js': {
          imports: [{ path: '@cortexkit/common-auth', external: true }],
        },
      },
    }),
  ).toThrow('forbidden compiler/common edge')
})

test(
  'build.product_two_roots',
  async () =>
    withBuildPhaseClock('build.product_two_roots', 120000, async () => {
      const second = await buildPhase('product.fixture full', () =>
        fixture(true),
      )
      const link = join(owned, 'linked-product')
      await buildPhase('product.symlink', () => symlink(second, link, 'dir'))
      await buildPhase('product.buildTui', () =>
        buildTui({ packageRoot: link }),
      )
      for (const tree of ['src/tui-raw', 'src/tui-compiled']) {
        expect(
          await buildPhase(`product.hashes ${tree} second`, () =>
            hashes(second, tree),
          ),
        ).toEqual(
          await buildPhase(`product.hashes ${tree} first`, () =>
            hashes(product, tree),
          ),
        )
        for (const path of await buildPhase(`product.inventory ${tree}`, () =>
          inventory(join(second, tree)),
        )) {
          const code = await buildPhase(
            `product.readFile ${tree}/${path}`,
            () => readFile(join(second, tree, path), 'utf8'),
          )
          expect(code).not.toContain(PACKAGE_ROOT)
          expect(code).not.toContain(owned)
        }
      }
    }),
  120000,
)

test('build.public_faults', async () => {
  const root = await fixture()
  await buildTui({ packageRoot: root })
  await rm(join(root, 'src/tui.tsx'))
  await expect(buildTui({ packageRoot: root })).rejects.toThrow()
  expect(await inventory(join(root, 'src'))).toEqual([])
  await writeFile(
    join(root, 'src/tui.tsx'),
    'export default () => <text>broken',
  )
  await expect(buildTui({ packageRoot: root })).rejects.toThrow()
  expect(await inventory(join(root, 'src'))).toEqual(['tui.tsx'])
  await writeFile(
    join(root, 'src/tui.tsx'),
    'export default () => <text>valid</text>',
  )
  // Omit the runtime tree from published files so their comparison deliberately fails
  // only after both raw and runtime compiler variants ran; both trees must then be removed.
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'owned-refusal',
      version: '1.0.0',
      files: ['src/tui-raw/'],
    }),
  )
  await expect(buildTui({ packageRoot: root })).rejects.toThrow(
    'Published destination differs from emitted',
  )
  expect(await inventory(join(root, 'src'))).toEqual(['tui.tsx'])
}, 120000)

test('build.stale_removal', async () => {
  const root = await fixture()
  await buildTui({ packageRoot: root })
  for (const tree of ['tui-raw', 'tui-compiled'])
    await writeFile(join(root, 'src', tree, 'stale.js'), 'old artifact')
  await buildTui({ packageRoot: root })
  for (const tree of ['tui-raw', 'tui-compiled'])
    expect(await inventory(join(root, 'src', tree))).not.toContain('stale.js')
}, 120000)

test('build.map_admission_preserves_unowned', async () => {
  async function mapSnapshot(path: string) {
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (!info) return { kind: 'missing' }
    if (info.isSymbolicLink())
      return {
        kind: 'symlink',
        target: await readlink(path),
        bytes: (await readFile(path)).toString('hex'),
      }
    if (info.isDirectory())
      return {
        kind: 'directory',
        files: await hashes(dirname(path), 'tui-build-map.json'),
      }
    return {
      kind: 'file',
      links: info.nlink,
      bytes: (await readFile(path)).toString('hex'),
    }
  }
  for (const kind of [
    'unrelated',
    'malformed',
    'wrong-schema',
    'wrong-compiler',
    'symlink',
    'hardlink',
    'directory',
  ]) {
    const root = await fixture()
    for (const tree of ['src/tui-raw', 'src/tui-compiled']) {
      await mkdir(join(root, tree), { recursive: true })
      await writeFile(
        join(root, tree, 'canary.js'),
        `export default ${JSON.stringify(tree)}\n`,
      )
    }
    await mkdir(join(root, 'dist'))
    const map = join(root, 'dist/tui-build-map.json')
    const valid = JSON.stringify({
      schema: 1,
      compiler: '@cortexkit/common-auth/tui-build@0.9.4',
    })
    if (kind === 'directory') {
      await mkdir(map)
      await writeFile(
        join(map, 'canary.json'),
        '{"owned":"directory content"}\n',
      )
    } else if (kind === 'symlink' || kind === 'hardlink') {
      const anchor = join(root, 'dist/map-anchor.json')
      await writeFile(anchor, valid)
      if (kind === 'symlink') await symlink(anchor, map)
      else await link(anchor, map)
    } else
      await writeFile(
        map,
        kind === 'malformed'
          ? 'unrelated non-JSON bytes\n'
          : JSON.stringify(
              kind === 'unrelated'
                ? { owned: 'unrelated content' }
                : kind === 'wrong-schema'
                  ? {
                      schema: 2,
                      compiler: '@cortexkit/common-auth/tui-build@0.9.4',
                    }
                  : { schema: 1, compiler: 'unrelated-compiler' },
            ),
      )
    const beforeMap = await mapSnapshot(map)
    const beforeRaw = await hashes(root, 'src/tui-raw')
    const beforeRuntime = await hashes(root, 'src/tui-compiled')
    await expect(buildTui({ packageRoot: root })).rejects.toThrow()
    expect(
      await mapSnapshot(map),
      `unowned map bytes survive admission refusal: ${kind}`,
    ).toEqual(beforeMap)
    expect(
      await hashes(root, 'src/tui-raw'),
      `raw canary preserved: ${kind}`,
    ).toEqual(beforeRaw)
    expect(
      await hashes(root, 'src/tui-compiled'),
      `runtime canary preserved: ${kind}`,
    ).toEqual(beforeRuntime)
  }
}, 120000)

test('build.predecessor_0320_maps_are_owned', async () => {
  const root = await fixture(true)
  await buildTuiRoots({ packageRoot: root })
  // A version update must replace its own predecessor's maps, not reject them as unrelated files.
  for (const profile of TUI_ROOTS) {
    const path = join(root, profile.map)
    const previous = JSON.parse(await readFile(path, 'utf8'))
    previous.compiler = '@cortexkit/common-auth/tui-build@0.32.0'
    previous.predecessorCanary = true
    await writeFile(path, `${JSON.stringify(previous, null, 2)}\n`)
    for (const tree of [profile.raw, profile.runtime])
      await writeFile(
        join(root, tree, 'predecessor-canary.js'),
        'old owned output',
      )
  }
  await buildTuiRoots({ packageRoot: root })
  for (const profile of TUI_ROOTS) {
    const rebuilt = JSON.parse(await readFile(join(root, profile.map), 'utf8'))
    expect(rebuilt.compiler).toBe('@cortexkit/common-auth/tui-build@0.69.0')
    expect(rebuilt).not.toHaveProperty('predecessorCanary')
    for (const tree of [profile.raw, profile.runtime])
      expect(await inventory(join(root, tree))).not.toContain(
        'predecessor-canary.js',
      )
  }
}, 120000)

test('build.map_admission_valid_generated', async () => {
  const root = await fixture()
  await buildTui({ packageRoot: root })
  const map = join(root, 'dist/tui-build-map.json')
  const raw = await hashes(root, 'src/tui-raw')
  const runtime = await hashes(root, 'src/tui-compiled')
  const generated = await readFile(map)
  expect(JSON.parse(generated.toString()).compiler).toBe(
    '@cortexkit/common-auth/tui-build@0.69.0',
  )
  for (const compiler of [
    // Rebuilding an existing generated tree must admit the predecessor map.
    '@cortexkit/common-auth/tui-build@0.66.0',
    '@cortexkit/common-auth/tui-build@0.64.0',
    '@cortexkit/common-auth/tui-build@0.63.2',
    '@cortexkit/common-auth/tui-build@0.63.0',
    '@cortexkit/common-auth/tui-build@0.62.2',
    '@cortexkit/common-auth/tui-build@0.62.1',
    '@cortexkit/common-auth/tui-build@0.61.1',
    '@cortexkit/common-auth/tui-build@0.61.0',
    '@cortexkit/common-auth/tui-build@0.60.5',
    '@cortexkit/common-auth/tui-build@0.60.4',
    '@cortexkit/common-auth/tui-build@0.60.3',
    '@cortexkit/common-auth/tui-build@0.59.0',
    '@cortexkit/common-auth/tui-build@0.57.0',
    '@cortexkit/common-auth/tui-build@0.56.1',
    '@cortexkit/common-auth/tui-build@0.56.0',
    '@cortexkit/common-auth/tui-build@0.55.2',
    '@cortexkit/common-auth/tui-build@0.55.0',
    '@cortexkit/common-auth/tui-build@0.54.1',
    '@cortexkit/common-auth/tui-build@0.53.0',
    '@cortexkit/common-auth/tui-build@0.52.1',
    '@cortexkit/common-auth/tui-build@0.9.4',
    '@cortexkit/common-auth/tui-build@0.11.4',
    '@cortexkit/common-auth/tui-build@0.31.0',
    '@cortexkit/common-auth/tui-build@0.32.1',
    '@cortexkit/common-auth/tui-build@0.33.0',
    '@cortexkit/common-auth/tui-build@0.34.0',
    '@cortexkit/common-auth/tui-build@0.35.0',
    '@cortexkit/common-auth/tui-build@0.36.0',
    '@cortexkit/common-auth/tui-build@0.37.0',
    '@cortexkit/common-auth/tui-build@0.37.1',
    '@cortexkit/common-auth/tui-build@0.38.0',
    '@cortexkit/common-auth/tui-build@0.39.0',
    '@cortexkit/common-auth/tui-build@0.39.1',
    '@cortexkit/common-auth/tui-build@0.40.0',
    '@cortexkit/common-auth/tui-build@0.47.0',
    '@cortexkit/common-auth/tui-build@0.48.0',
    '@cortexkit/common-auth/tui-build@0.49.0',
    '@cortexkit/common-auth/tui-build@0.49.1',
    '@cortexkit/common-auth/tui-build@0.49.2',
    '@cortexkit/common-auth/tui-build@0.50.0',
  ]) {
    const previous = JSON.parse(generated.toString())
    previous.compiler = compiler
    await writeFile(map, `${JSON.stringify(previous, null, 2)}\n`)
    await buildTui({ packageRoot: root })
    expect(await readFile(map)).toEqual(generated)
  }
  await writeFile(join(root, 'src/tui-raw/stale.js'), 'previous raw output')
  await writeFile(
    join(root, 'src/tui-compiled/stale.js'),
    'previous runtime output',
  )
  await buildTui({ packageRoot: root })
  expect(await hashes(root, 'src/tui-raw')).toEqual(raw)
  expect(await hashes(root, 'src/tui-compiled')).toEqual(runtime)
  expect(await readFile(map)).toEqual(generated)
  await rm(join(root, 'src/tui.tsx'))
  await expect(buildTui({ packageRoot: root })).rejects.toThrow()
  expect(await inventory(join(root, 'src'))).toEqual([])
  await expect(readFile(map)).rejects.toThrow('ENOENT')
}, 120000)

test('build.selector_inert', async () => {
  for (const root of TUI_ROOTS) await verifySelectors(product, root)
  const entry = await readFile(join(PACKAGE_ROOT, 'src/tui/entry.mjs'), 'utf8')
  const ast = ts.createSourceFile(
    'entry.mjs',
    entry,
    ts.ScriptTarget.Latest,
    true,
  )
  const imports = ast.statements
    .filter(ts.isImportDeclaration)
    .map((node) => (node.moduleSpecifier as ts.StringLiteral).text)
  expect(imports).toEqual(['../common-auth-embedded/tui/index.js'])
  expect(entry).toContain("new URL('../tui-raw/tui.tsx', import.meta.url).href")
  expect(entry).toContain(
    "new URL('../tui-compiled/tui.js', import.meta.url).href",
  )
  expect(entry).toContain(
    "new URL('../tui-ga-raw/host-ga.tsx', import.meta.url).href",
  )
  expect(entry).toContain(
    "new URL('../tui-ga-compiled/host-ga.js', import.meta.url)",
  )
  // Lazy: importing the entry loads neither root.
  expect(entry).not.toContain('await loadTui(')
  expect(entry).not.toMatch(/^export default await/m)
  const hybrid = (
    await import(pathToFileURL(join(PACKAGE_ROOT, 'src/tui/entry.mjs')).href)
  ).default
  expect(Object.keys(hybrid).sort()).toEqual(['id', 'setup', 'tui'])
  expect(hybrid.id).toBe('cortexkit.antigravity-auth')
  // The declaration imports no host SDK: either host's plugin type accepts it.
  const declaration = await readFile(
    join(PACKAGE_ROOT, 'src/tui/entry.d.mts'),
    'utf8',
  )
  expect(declaration).not.toMatch(/^\s*import\s/m)
  const copy = join(product, 'src/tui-raw/selector.js')
  const bytes = await readFile(copy)
  try {
    await writeFile(copy, '// altered selector fixture\n')
    await expect(verifySelectors(product)).rejects.toThrow(
      'differs from canonical',
    )
  } finally {
    await writeFile(copy, bytes)
  }
})

test('graph.authored_sidebar_both_roots_keep_host_externals', async () => {
  const root = await fixture(true)
  for (const profile of TUI_ROOTS) {
    const entry = join(root, profile.entry)
    const specifier = relative(
      dirname(entry),
      join(root, 'src/common-auth-embedded/quota-sidebar/index.tsx'),
    ).replaceAll('\\', '/')
    await writeFile(
      entry,
      `${await readFile(entry, 'utf8')}\nexport { SidebarFrame } from './${specifier}'\n`,
    )
    const graph = await auditGraph(entry)
    expect(graph.files).toContain(
      join(root, 'src/common-auth-embedded/quota-sidebar/index.tsx'),
    )
    if (profile.name === 'ga') checkGaGraph(graph, 'source', root)
  }
  await buildTuiRoots({ packageRoot: root })
  for (const profile of TUI_ROOTS) {
    const baseline = JSON.parse(
      await readFile(join(product, profile.map), 'utf8'),
    )
    const admitted = JSON.parse(await readFile(join(root, profile.map), 'utf8'))
    for (const variant of ['raw', 'runtime'] as const) {
      const tree = profile[variant]
      const entry = variant === 'raw' ? profile.rawEntry : profile.runtimeEntry
      const before = await auditGraph(join(product, tree, entry))
      const after = await auditGraph(join(root, tree, entry))
      expect(after.externals).toEqual(before.externals)
      // The public raw map also records erased type imports, including the sidebar's JSX type.
      expect(admitted[variant].externals).toEqual(
        variant === 'raw'
          ? [...new Set([...baseline.raw.externals, '@opentui/solid'])].sort()
          : baseline.runtime.externals,
      )
      const sidebar = admitted[variant].files.find((file: { source: string }) =>
        file.source.endsWith('/common-auth-embedded/quota-sidebar/index.tsx'),
      )
      expect(sidebar).toBeDefined()
      expect(after.files).toContain(join(root, sidebar.output))
      expect(
        admitted[variant].files.filter((file: { source: string }) =>
          file.source.endsWith('/@cortexkit/opencode-sidebar/src/index.tsx'),
        ),
      ).toHaveLength(1)
      for (const host of ['solid-js', '@opentui/core', '@opentui/solid']) {
        expect(
          admitted[variant].files.filter((file: { source: string }) =>
            file.source.includes(`/node_modules/${host}/`),
          ),
        ).toHaveLength(0)
        if (variant === 'raw')
          expect(
            admitted.raw.externals.filter((name: string) => name === host),
          ).toHaveLength(1)
      }
      expect(
        admitted[variant].files
          .filter((file: { source: string }) =>
            file.source.includes('node_modules/'),
          )
          .map((file: { source: string }) => file.source),
      ).toEqual(
        baseline[variant].files
          .filter((file: { source: string }) =>
            file.source.includes('node_modules/'),
          )
          .map((file: { source: string }) => file.source),
      )
    }
  }
}, 120000)

test('graph.ga_roots', async () => {
  const source = await auditGraph(join(product, GA_TUI_ROOT.entry))
  const frame = await realpath(
    Bun.resolveSync('@cortexkit/opencode-sidebar', PACKAGE_ROOT),
  )
  expect(source.files).toContain(frame)
  expect(
    source.files
      .filter((path) => path !== frame)
      .map((path) => relative(product, path))
      .sort(),
  ).toEqual([
    'src/common-auth-embedded/quota-sidebar/index.tsx',
    ...['codec', 'format', 'index', 'map', 'merge', 'projection'].map(
      (name) => `src/common-auth-embedded/quota/${name}.js`,
    ),
    'src/ga/tui/host-ga.tsx',
    'src/quota-presentation.ts',
    'src/sidebar-projection.ts',
    'src/tui/command-dialogs.tsx',
    'src/tui/host-api.ts',
    'src/tui/quota-layout.tsx',
    'src/tui/route-layout.ts',
    'src/tui/sidebar-frame.tsx',
  ])
  checkGaGraph(source, 'source', product)
  const map = JSON.parse(await readFile(join(product, GA_TUI_ROOT.map), 'utf8'))
  expect(map.compiler).toBe('@cortexkit/common-auth/tui-build@0.69.0')
  for (const [variant, tree, entry, kind] of [
    [map.raw, GA_TUI_ROOT.raw, GA_TUI_ROOT.rawEntry, 'raw'],
    [map.runtime, GA_TUI_ROOT.runtime, GA_TUI_ROOT.runtimeEntry, 'runtime'],
  ] as const) {
    const graph = await auditGraph(join(product, tree, entry))
    checkGaGraph(graph, kind, product)
    expect(graph.files.length).toBe(source.files.length)
    expect(
      variant.files
        .map((file: { output: string }) => file.output)
        .every((output: string) => output.startsWith(`${tree}/`)),
    ).toBe(true)
    for (const path of await inventory(join(product, tree))) {
      const code = await readFile(join(product, tree, path), 'utf8')
      // No development alias may reach shipped code.
      expect(code).not.toMatch(/(?:core|solid)-ga|solid-js-ga/)
    }
    if (kind === 'runtime')
      expect(graph.externals.sort()).toEqual([
        'opentui:runtime-module:%40opentui%2Fsolid',
        'opentui:runtime-module:solid-js',
      ])
  }
})

test('graph.sidebar_package_exact_source_only', async () => {
  const root = await fixture()
  const frame = await realpath(
    Bun.resolveSync('@cortexkit/opencode-sidebar', PACKAGE_ROOT),
  )
  for (const profile of TUI_ROOTS) {
    const entry = join(root, profile.entry)
    await mkdir(dirname(entry), { recursive: true })
    await writeFile(
      entry,
      "export { SidebarFrame } from '@cortexkit/opencode-sidebar'\n",
    )
    for (const types of [false, true]) {
      const graph = await auditGraph(entry, { packageRoot: root, types })
      expect(
        graph.files.filter((path) =>
          path.includes('/@cortexkit/opencode-sidebar/'),
        ),
      ).toEqual([frame])
      expect(graph.externals).not.toContain('@cortexkit/opencode-sidebar')
      if (profile.name === 'ga') checkGaGraph(graph, 'source', root)
    }
    for (const specifier of [
      '@cortexkit/opencode-sidebar/src/index.tsx',
      '@cortexkit/opencode-sidebar/src/other.tsx',
      '@cortexkit/opencode-sidebar/dist/index.js',
      '@cortexkit/opencode-sidebar?copy',
    ]) {
      await writeFile(entry, `export * from '${specifier}'\n`)
      for (const types of [false, true])
        await expect(
          auditGraph(entry, { packageRoot: root, types }),
        ).rejects.toThrow('graph: forbidden sidebar import')
    }
    const other = join(
      root,
      'node_modules/@cortexkit/opencode-sidebar/src/other.tsx',
    )
    await mkdir(dirname(other), { recursive: true })
    await writeFile(other, 'export const forbidden = true\n')
    await writeFile(
      entry,
      `export * from './${relative(dirname(entry), other).replaceAll('\\', '/')}'\n`,
    )
    for (const types of [false, true])
      await expect(
        auditGraph(entry, { packageRoot: root, types }),
      ).rejects.toThrow('graph: forbidden sidebar source')
  }
})

test('graph.ga_policy_refusals', async () => {
  const pkgRoot = '/x'
  const antigravityPkgRoot = '/work/antigravity/packages/opencode'
  checkGaGraph(
    {
      files: ['/x/src/ga/tui/host-ga.tsx'],
      externals: ['solid-js'],
    },
    'source',
    pkgRoot,
  )
  checkGaGraph(
    {
      files: [
        '/work/antigravity/packages/opencode/src/ga/tui/host-ga.tsx',
        '/work/antigravity/packages/opencode/src/common-auth-embedded/quota/codec.js',
      ],
      externals: ['solid-js'],
    },
    'source',
    antigravityPkgRoot,
  )
  const refusals: Array<
    [
      Parameters<typeof checkGaGraph>[0],
      'source' | 'runtime',
      string,
      string | undefined,
    ]
  > = [
    [
      { files: ['/x/src/rpc/port-file.ts'], externals: [] },
      'source',
      'forbidden GA source',
      pkgRoot,
    ],
    [
      {
        files: ['/work/antigravity/packages/opencode/src/rpc/port-file.ts'],
        externals: [],
      },
      'source',
      'forbidden GA source',
      antigravityPkgRoot,
    ],
    [
      {
        files: [
          '/work/antigravity/packages/opencode/src/plugin/src/storage.ts',
        ],
        externals: [],
      },
      'source',
      'forbidden GA source',
      antigravityPkgRoot,
    ],
    [
      {
        files: [
          '/work/antigravity/packages/opencode/src/antigravity/src/client.ts',
        ],
        externals: [],
      },
      'source',
      'forbidden GA source',
      antigravityPkgRoot,
    ],
    [
      {
        files: ['/work/other/src/ga/tui/host-ga.tsx'],
        externals: [],
      },
      'source',
      'forbidden GA source',
      antigravityPkgRoot,
    ],
    [
      { files: ['/x/src/tui/host-v1.tsx'], externals: [] },
      'source',
      'forbidden GA source',
      pkgRoot,
    ],
    [
      { files: ['/x/src/sidebar-state.ts'], externals: [] },
      'source',
      'forbidden GA source',
      pkgRoot,
    ],
    [
      {
        files: ['/x/src/common-auth-embedded/commands/menu.js'],
        externals: [],
      },
      'source',
      'forbidden GA source',
      pkgRoot,
    ],
    [
      { files: ['/x/src/plugin/storage.ts'], externals: [] },
      'source',
      'forbidden GA source',
      pkgRoot,
    ],
    [
      { files: [], externals: ['@opencode-ai/plugin/tui'] },
      'source',
      'forbidden GA external',
      pkgRoot,
    ],
    [
      {
        files: [],
        externals: ['@cortexkit/antigravity-auth-core/fetch-timeout'],
      },
      'source',
      'forbidden GA external',
      pkgRoot,
    ],
    [
      { files: [], externals: ['@opentui/solid-ga'] },
      'source',
      'forbidden GA external',
      pkgRoot,
    ],
    [
      { files: [], externals: ['solid-js'] },
      'runtime',
      'not a host module',
      pkgRoot,
    ],
    [
      { files: [], externals: ['opentui:runtime-module:solid-js-ga'] },
      'runtime',
      'not a host module',
      pkgRoot,
    ],
  ]
  for (const [graph, kind, message, root] of refusals)
    expect(() => checkGaGraph(graph, kind, root)).toThrow(message)
})

test('build.roots_failure_removes_every_root', async () => {
  const root = await fixture(true)
  await buildTuiRoots({ packageRoot: root })
  for (const tree of TUI_ROOTS.flatMap((item) => [item.raw, item.runtime]))
    expect((await inventory(join(root, tree))).length).toBeGreaterThan(0)
  const gaEntry = join(root, GA_TUI_ROOT.entry)
  const original = await readFile(gaEntry)
  try {
    // A GA root that reaches the OpenCode 1 adapter is refused, and the
    // already-built OpenCode 1 trees go with it.
    await writeFile(
      gaEntry,
      `import '../../tui/host-v1'\n${original.toString()}`,
    )
    await expect(buildTuiRoots({ packageRoot: root })).rejects.toThrow(
      'forbidden GA source',
    )
    for (const item of TUI_ROOTS) {
      for (const tree of [item.raw, item.runtime])
        await expect(lstat(join(root, tree))).rejects.toThrow('ENOENT')
      await expect(lstat(join(root, item.map))).rejects.toThrow('ENOENT')
    }
  } finally {
    await writeFile(gaEntry, original)
  }
}, 180000)

test('build.ga_map_admission_preserves_unowned', async () => {
  const root = await fixture(true)
  await mkdir(join(root, 'dist'))
  const map = join(root, GA_TUI_ROOT.map)
  await writeFile(map, JSON.stringify({ owned: 'unrelated content' }))
  for (const tree of [GA_TUI_ROOT.raw, GA_TUI_ROOT.runtime]) {
    await mkdir(join(root, tree), { recursive: true })
    await writeFile(join(root, tree, 'canary.js'), 'export default 1\n')
  }
  await expect(buildTuiRoots({ packageRoot: root })).rejects.toThrow(
    'not owned generated metadata',
  )
  expect(await readFile(map, 'utf8')).toBe(
    JSON.stringify({ owned: 'unrelated content' }),
  )
  for (const tree of [GA_TUI_ROOT.raw, GA_TUI_ROOT.runtime])
    expect(await inventory(join(root, tree))).toEqual(['canary.js'])
})

test('release.preserves_tested_npm', async () => {
  const workflow = await readFile(
    join(repo, '.github/workflows/release.yml'),
    'utf8',
  )
  const globalNpmChanges = workflow
    .split('\n')
    .filter((line) =>
      /\bnpm\s+(?:install|i|update|upgrade)\b[^\n]*(?:--global|-g)\b/.test(
        line,
      ),
    )
  expect(globalNpmChanges).toEqual([])
})

test('build.prerequisite_order', async () => {
  for (const path of ['package.json', 'packages/opencode/package.json']) {
    const pkg = JSON.parse(await readFile(join(repo, path), 'utf8'))
    for (const name of [
      'typecheck',
      'test',
      'lint',
      'format',
      'format:check',
      'build',
      'build:tui',
      'prepublishOnly',
      'smoke:tui',
    ])
      expect(
        pkg.scripts[name],
        `build.prerequisite_order: missing ${path} ${name}`,
      ).toStartWith('bun run embed:check && ')
    if (path === 'package.json')
      expect(pkg.scripts['test:e2e:opencode-v2:local']).not.toContain(
        'embed:check',
      )
  }
  // release.sh only verifies CI and Windows results before tagging; it installs and
  // builds nothing itself, so the install-order rule applies to the two workflows.
  const releaseScript = await readFile(join(repo, 'scripts/release.sh'), 'utf8')
  expect(releaseScript).not.toMatch(/\bbun install\b/)
  expect(releaseScript).toContain('bun scripts/check-release-ci.ts')
  for (const path of [
    '.github/workflows/ci.yml',
    '.github/workflows/release.yml',
  ]) {
    const code = await readFile(join(repo, path), 'utf8')
    expect(code).toContain('1.4.2')
    const install =
      'bun install --cwd tools/common-auth-build --frozen-lockfile --ignore-scripts'
    const archiveCheck =
      'bun packages/opencode/scripts/embed-common-auth.ts --check'
    const lines = code.split('\n').map((line) => line.trim())
    const installs = lines.flatMap((line, index) =>
      line === install ? [index] : [],
    )
    expect(installs.length).toBeGreaterThan(0)
    for (const index of installs) expect(lines[index - 1]).toBe(archiveCheck)
    expect(code).not.toContain('test -f tools/common-auth-build/inputs/')
    expect(code.indexOf('bun run embed:check')).toBeLessThan(
      code.indexOf('bun run typecheck'),
    )
  }
  for (const path of [
    'packages/opencode/tsconfig.json',
    'packages/opencode/tsconfig.build.json',
    'tsconfig.scripts.json',
  ]) {
    const cfg = ts.readConfigFile(join(repo, path), ts.sys.readFile).config
    const parsed = ts.parseJsonConfigFileContent(
      cfg,
      ts.sys,
      dirname(join(repo, path)),
    )
    expect(
      parsed.fileNames.some((path) =>
        /\/tui-(?:ga-)?(raw|compiled)\//.test(path),
      ),
    ).toBe(false)
    expect(
      parsed.fileNames.some((path) =>
        /\/common-auth-embedded\/.*\.js$/.test(path),
      ),
    ).toBe(false)
  }
})

test('identity.distinct_sources', async () => {
  const root = await fixture()
  for (const name of ['a', 'b']) {
    await mkdir(join(root, name))
    await writeFile(
      join(root, name, 'counter.ts'),
      'let counter = 0; export const next = () => ++counter\n',
    )
  }
  await writeFile(
    join(root, 'src/tui.tsx'),
    'import { next as a } from "../a/counter"; import { next as b } from "../b/counter"; export default () => [a(), b()]\n',
  )
  const program = ts.createProgram([join(root, 'src/tui.tsx')], {
    outDir: join(root, 'tsc'),
    rootDir: root,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    types: [],
    skipLibCheck: false,
  })
  expect(ts.getPreEmitDiagnostics(program)).toHaveLength(0)
  expect(program.emit().emitSkipped).toBe(false)
  await buildTui({ packageRoot: root })
  for (const domain of ['server', 'cli'])
    await bundle({
      entryPoints: [join(root, 'src/tui.tsx')],
      outfile: join(root, `${domain}.js`),
      bundle: true,
      platform: 'node',
      format: 'esm',
    })
  for (const entry of [
    'src/tui.tsx',
    'tsc/src/tui.js',
    'server.js',
    'cli.js',
    'src/tui-raw/tui.tsx',
    'src/tui-compiled/tui.js',
  ]) {
    const mod = await import(pathToFileURL(join(root, entry)).href)
    expect(mod.default(), entry).toEqual([1, 1])
    expect(mod.default(), entry).toEqual([2, 2])
  }
  for (const tree of ['tui-raw', 'tui-compiled'])
    expect(
      (await inventory(join(root, 'src', tree))).filter((path) =>
        path.endsWith('-counter.js'),
      ),
    ).toHaveLength(2)
}, 120000)

test('pack.paths', async () => {
  await buildLibrary(product)
  const tar = await pack(product, join(owned, `tar-${serial++}`), 'npm', false)
  await inspectPack(tar, join(owned, `inspect-${serial++}`))
  const pkgPath = join(product, 'package.json'),
    original = await readFile(pkgPath)
  const pkg = JSON.parse(original.toString())
  pkg.files = pkg.files.filter((path: string) => path !== 'src/tui-raw/')
  try {
    await writeFile(pkgPath, JSON.stringify(pkg))
    const omitted = await pack(
      product,
      join(owned, `tar-${serial++}`),
      'npm',
      false,
    )
    await expect(
      inspectPack(omitted, join(owned, `inspect-${serial++}`)),
    ).rejects.toThrow('src/tui-raw')
  } finally {
    await writeFile(pkgPath, original)
  }
}, 120000)

test('pack.copy_order', async () => {
  const path = join(product, 'dist/src/common-auth-embedded/rpc/client.d.ts')
  const original = await readFile(path)
  try {
    await writeFile(path, 'export declare const wrongInferredFacade: boolean\n')
    const tar = await pack(
      product,
      join(owned, `tar-${serial++}`),
      'npm',
      false,
    )
    await expect(
      inspectPack(tar, join(owned, `inspect-${serial++}`)),
    ).rejects.toThrow(
      'pack.copy_order: dist/src/common-auth-embedded/rpc/client.d.ts',
    )
  } finally {
    await writeFile(path, original)
  }
}, 120000)

test('pack.regeneration_paths', async () => {
  const stale = join(product, 'src/tui-raw/stale.js')
  try {
    await writeFile(stale, 'old artifact')
    const tar = await pack(
      product,
      join(owned, `tar-${serial++}`),
      'npm',
      false,
    )
    await expect(
      inspectPack(tar, join(owned, `inspect-${serial++}`)),
    ).rejects.toThrow('pack.regeneration_paths: src/tui-raw')
  } finally {
    await rm(stale)
  }
}, 120000)

test('pack.repository_input_excluded', async () => {
  const path = join(product, 'tools/common-auth-build/inputs')
  await mkdir(path, { recursive: true })
  await writeFile(join(path, 'fixture.tgz'), 'repository-only fixture')
  const pkgPath = join(product, 'package.json'),
    original = await readFile(pkgPath)
  const pkg = JSON.parse(original.toString())
  pkg.files.push('tools/')
  try {
    await writeFile(pkgPath, JSON.stringify(pkg))
    const tar = await pack(
      product,
      join(owned, `tar-${serial++}`),
      'bun',
      false,
    )
    await expect(
      inspectPack(tar, join(owned, `inspect-${serial++}`)),
    ).rejects.toThrow('pack.repository_input_excluded: private input shipped')
  } finally {
    await writeFile(pkgPath, original)
    await rm(join(product, 'tools'), { recursive: true, force: true })
  }
}, 120000)

test('async build command preserves output and nonzero exit status', async () => {
  const result = await runCommand(
    process.execPath,
    [
      '-e',
      "process.stdout.write('command output'); process.stderr.write('command error'); process.exitCode = 7",
    ],
    { cwd: repo, deadlineMs: 2_000 },
  )

  expect(result.status).toBe(7)
  expect(result.stdout).toBe('command output')
  expect(result.stderr).toBe('command error')
})

test('async build command kills a child at its deadline and names the command', async () => {
  const command = process.execPath

  await expect(
    runCommand(command, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: repo,
      deadlineMs: 250,
    }),
  ).rejects.toThrow(`Command timed out after 250 ms: ${command}`)
})

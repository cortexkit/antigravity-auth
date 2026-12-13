import {
  lstat,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  inputPath,
  producerVersion,
  productionPin,
  readVerifiedArchive,
  sha256,
  validatePublication,
} from '../../packages/opencode/scripts/embed-common-auth.ts'

const toolRoot = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(toolRoot, '../..')

async function verifiedCompiler() {
  if (typeof Bun === 'undefined' || Bun.version !== '1.4.2')
    throw new Error('TUI compiler requires Bun 1.4.2')
  const archive = readVerifiedArchive(
    await readFile(resolve(repoRoot, inputPath)),
    productionPin,
  )
  validatePublication(archive)
  for (const [name, version] of Object.entries({
    '@cortexkit/common-auth': producerVersion,
    '@opentui/core': '0.5.14',
    '@opentui/solid': '0.5.14',
    'solid-js': '1.9.12',
    typescript: '6.0.3',
  })) {
    const installed = await realpath(
      resolve(toolRoot, 'node_modules', name, 'package.json'),
    )
    // path.relative keeps the containment check valid for Windows paths.
    const inside = relative(
      resolve(await realpath(toolRoot), 'node_modules'),
      installed,
    )
    if (
      inside === '' ||
      inside === '..' ||
      inside.startsWith(`..${sep}`) ||
      isAbsolute(inside)
    )
      throw new Error(`Private tool root escaped: ${name}`)
    if (JSON.parse(await readFile(installed, 'utf8')).version !== version)
      throw new Error(`Private tool version mismatch: ${name}`)
  }
  const producer = resolve(toolRoot, 'node_modules/@cortexkit/common-auth')
  for (const path of [
    'package.json',
    'dist/tui/index.js',
    'dist/tui-build/index.js',
    'dist/tui-build/build-tui.js',
    'dist/tui-build/walker.js',
    'dist/tui-build/publish-list.js',
  ]) {
    if (
      !(await readFile(resolve(producer, path))).equals(
        archive.get(`package/${path}`),
      )
    )
      throw new Error(`Installed producer bytes mismatch: ${path}`)
  }
  return import('@cortexkit/common-auth/tui-build')
}

function destination(packageRoot, path) {
  if (typeof path !== 'string' || !isAbsolute(path))
    throw new Error(`Build path must be absolute: ${path}`)
  const child = relative(packageRoot, path)
  if (!child || !within(packageRoot, path))
    throw new Error(`Output must be inside package root: ${path}`)
  return resolve(path)
}

function within(parent, path) {
  const child = relative(parent, path)
  return (
    !child ||
    (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
  )
}

async function inspectDestination(packageRoot, path, kind) {
  let current = packageRoot
  const parts = relative(packageRoot, path).split(sep)
  for (const [index, part] of parts.entries()) {
    current = resolve(current, part)
    const info = await lstat(current).catch((error) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (!info) continue
    // Resolve the package root once. Reject links within output paths because
    // they could redirect output into a handwritten source tree.
    if (info.isSymbolicLink())
      throw new Error(`Build output aliases are not admitted: ${current}`)
    const final = index === parts.length - 1
    if (!(final && kind === 'map') && !info.isDirectory())
      throw new Error(`Build output directory is not a directory: ${current}`)
    if (final && kind === 'map' && (!info.isFile() || info.nlink !== 1))
      throw new Error(`Build map must be a regular unaliased file: ${current}`)
    current = await realpath(current)
    if (!within(packageRoot, current))
      throw new Error(`Resolved output escaped package root: ${current}`)
    if (final && kind === 'map') {
      // Existing maps must have the generated-map format, not unrelated authored content.
      const previous = await readFile(current, 'utf8')
      let map
      try {
        map = JSON.parse(previous)
      } catch {
        throw new Error(`Existing build map is not a generated map: ${current}`)
      }
      if (
        map?.schema !== 1 ||
        // Recognize this repository's earlier compiler outputs so an upgrade
        // can replace its own build map without overwriting an unrelated file.
        ![
          '@cortexkit/common-auth/tui-build@0.9.4',
          '@cortexkit/common-auth/tui-build@0.11.4',
          '@cortexkit/common-auth/tui-build@0.11.6',
          '@cortexkit/common-auth/tui-build@0.13.0',
          '@cortexkit/common-auth/tui-build@0.14.1',
          '@cortexkit/common-auth/tui-build@0.14.2',
          '@cortexkit/common-auth/tui-build@0.15.0',
          '@cortexkit/common-auth/tui-build@0.16.0',
          '@cortexkit/common-auth/tui-build@0.19.0',
          '@cortexkit/common-auth/tui-build@0.21.1',
          '@cortexkit/common-auth/tui-build@0.22.0',
          '@cortexkit/common-auth/tui-build@0.23.0',
          '@cortexkit/common-auth/tui-build@0.24.0',
          '@cortexkit/common-auth/tui-build@0.25.0',
          '@cortexkit/common-auth/tui-build@0.26.0',
          '@cortexkit/common-auth/tui-build@0.27.1',
          '@cortexkit/common-auth/tui-build@0.28.0',
          '@cortexkit/common-auth/tui-build@0.29.0',
          '@cortexkit/common-auth/tui-build@0.31.0',
          '@cortexkit/common-auth/tui-build@0.32.0',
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
          '@cortexkit/common-auth/tui-build@0.42.0',
          '@cortexkit/common-auth/tui-build@0.43.0',
          '@cortexkit/common-auth/tui-build@0.44.0',
          '@cortexkit/common-auth/tui-build@0.45.0',
          '@cortexkit/common-auth/tui-build@0.47.0',
          '@cortexkit/common-auth/tui-build@0.48.0',
          '@cortexkit/common-auth/tui-build@0.49.0',
          '@cortexkit/common-auth/tui-build@0.49.1',
          '@cortexkit/common-auth/tui-build@0.49.2',
          '@cortexkit/common-auth/tui-build@0.50.0',
          '@cortexkit/common-auth/tui-build@0.52.0',
          '@cortexkit/common-auth/tui-build@0.52.1',
          '@cortexkit/common-auth/tui-build@0.53.0',
          '@cortexkit/common-auth/tui-build@0.54.1',
          '@cortexkit/common-auth/tui-build@0.55.0',
          '@cortexkit/common-auth/tui-build@0.55.1',
          '@cortexkit/common-auth/tui-build@0.55.2',
          '@cortexkit/common-auth/tui-build@0.56.0',
          '@cortexkit/common-auth/tui-build@0.56.1',
          '@cortexkit/common-auth/tui-build@0.57.0',
          '@cortexkit/common-auth/tui-build@0.59.0',
          '@cortexkit/common-auth/tui-build@0.60.3',
          '@cortexkit/common-auth/tui-build@0.60.4',
          '@cortexkit/common-auth/tui-build@0.60.5',
          '@cortexkit/common-auth/tui-build@0.61.0',
          '@cortexkit/common-auth/tui-build@0.61.1',
          '@cortexkit/common-auth/tui-build@0.62.1',
          '@cortexkit/common-auth/tui-build@0.62.2',
          '@cortexkit/common-auth/tui-build@0.63.0',
          '@cortexkit/common-auth/tui-build@0.63.2',
          '@cortexkit/common-auth/tui-build@0.64.0',
          '@cortexkit/common-auth/tui-build@0.66.0',
          `@cortexkit/common-auth/tui-build@${producerVersion}`,
        ].includes(map.compiler)
      )
        throw new Error(`Existing build map is not a generated map: ${current}`)
    }
  }
  return current
}

async function admitBuildPaths({
  packageRoot,
  entryFile,
  rawDir,
  runtimeDir,
  mapFile,
}) {
  for (const path of [packageRoot, entryFile]) {
    if (typeof path !== 'string' || !isAbsolute(path))
      throw new Error(`Build path must be absolute: ${path}`)
  }
  packageRoot = resolve(packageRoot)
  entryFile = resolve(entryFile)
  rawDir = destination(packageRoot, rawDir)
  runtimeDir = destination(packageRoot, runtimeDir)
  if (mapFile !== undefined) mapFile = destination(packageRoot, mapFile)
  if (within(rawDir, runtimeDir) || within(runtimeDir, rawDir))
    throw new Error('TUI outputs must be disjoint')
  if (within(rawDir, entryFile) || within(runtimeDir, entryFile))
    throw new Error('TUI output cannot contain its source entry')
  if (mapFile) {
    if (
      within(rawDir, mapFile) ||
      within(runtimeDir, mapFile) ||
      mapFile === entryFile
    )
      throw new Error(
        'Build map must be outside emitted trees and source entry',
      )
  }

  const root = await realpath(packageRoot)
  if (!(await stat(root)).isDirectory())
    throw new Error('Package root must be a directory')
  const entry = await realpath(entryFile)
  if (!(await stat(entry)).isFile())
    throw new Error('Source entry must be a regular file')
  const translate = (path) => resolve(root, relative(packageRoot, path))
  const raw = await inspectDestination(root, translate(rawDir), 'directory')
  const runtime = await inspectDestination(
    root,
    translate(runtimeDir),
    'directory',
  )
  const map =
    mapFile === undefined
      ? undefined
      : await inspectDestination(root, translate(mapFile), 'map')
  if (within(raw, runtime) || within(runtime, raw))
    throw new Error('Resolved TUI outputs must be disjoint')
  if (within(raw, entry) || within(runtime, entry))
    throw new Error('Resolved TUI output cannot contain its source entry')
  if (
    map !== undefined &&
    (within(raw, map) || within(runtime, map) || map === entry)
  )
    throw new Error(
      'Resolved build map must be outside emitted trees and source entry',
    )
  return {
    packageRoot: root,
    entryFile: entry,
    rawDir: raw,
    runtimeDir: runtime,
    mapFile: map,
  }
}

/** Coordinate the build steps; the public compiler APIs perform graph traversal, output naming and transforms. */
export async function buildCommonAuthTui(options) {
  // This is a static filesystem preflight, not a lock against concurrent changes.
  // Admission failures cannot enter the compiler, write outputs or run failure cleanup.
  const { packageRoot, entryFile, rawDir, runtimeDir, mapFile } =
    await admitBuildPaths(options)
  try {
    const { buildTui, loadSolidTransform, assertEmittedPublishList } =
      await verifiedCompiler()
    // The public publish-list assertion invokes npm pack locally; disallow acquisition there too.
    process.env.npm_config_offline = 'true'
    const raw = await buildTui(entryFile, 'raw', rawDir, { inline: [] })
    const runtime = await buildTui(entryFile, 'runtime', runtimeDir, {
      inline: [],
      loadSolidTransform,
    })
    // private-files is loaded only on Windows. Keep its package lazy and outside
    // both renderer trees, rather than giving the public compiler an inline root.
    await assertEmittedPublishList(packageRoot, rawDir, raw.emitted)
    await assertEmittedPublishList(packageRoot, runtimeDir, runtime.emitted)
    const portable = (path) => relative(packageRoot, path).split('\\').join('/')
    const describe = async (result, dir) => ({
      selector: result.selector,
      externals: [...result.externals].sort(),
      files: await Promise.all(
        result.emitted.map(async (path, index) => ({
          source: portable(result.sources[index]),
          output: portable(resolve(dir, path)),
          bytes: (await readFile(resolve(dir, path))).length,
          sha256: sha256(await readFile(resolve(dir, path))),
          transform:
            path === result.selector
              ? 'verbatim-selector'
              : dir === rawDir
                ? 'public-raw'
                : 'public-solid-runtime',
        })),
      ),
    })
    const map = {
      schema: 1,
      compiler: `@cortexkit/common-auth/tui-build@${producerVersion}`,
      bun: Bun.version,
      raw: await describe(raw, rawDir),
      runtime: await describe(runtime, runtimeDir),
    }
    if (mapFile) await writeFile(mapFile, `${JSON.stringify(map, null, 2)}\n`)
    return map
  } catch (error) {
    // A partial raw tree or previous runtime tree must never masquerade as a fresh build.
    await Promise.all(
      [rawDir, runtimeDir, ...(mapFile ? [mapFile] : [])].map((path) =>
        rm(path, { recursive: true, force: true }),
      ),
    )
    throw error
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const options = {}
  const names = {
    '--package-root': 'packageRoot',
    '--entry': 'entryFile',
    '--raw-dir': 'rawDir',
    '--runtime-dir': 'runtimeDir',
    '--map': 'mapFile',
  }
  for (let index = 0; index < args.length; index += 2) {
    const name = names[args[index]]
    if (!name || !args[index + 1] || options[name])
      throw new Error(
        'Expected unique --package-root, --entry, --raw-dir, --runtime-dir and optional --map absolute paths',
      )
    options[name] = args[index + 1]
  }
  for (const name of ['packageRoot', 'entryFile', 'rawDir', 'runtimeDir']) {
    if (!options[name]) throw new Error(`Missing build argument: ${name}`)
  }
  const result = await buildCommonAuthTui(options)
  console.log(
    `Public TUI build: ${result.raw.files.length} raw, ${result.runtime.files.length} runtime files`,
  )
}

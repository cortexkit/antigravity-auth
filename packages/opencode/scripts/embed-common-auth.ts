import { createHash } from 'node:crypto'
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

export const inputPath =
  'tools/common-auth-build/inputs/cortexkit-common-auth-0.66.0.tgz'
export const producerVersion = '0.66.0'
export const artifactStatus = 'published'
export const outputPath = 'packages/opencode/src/common-auth-embedded'
export const productionPin = Object.freeze({
  archiveBytes: 545881,
  shasum: '3f513acda55de425bac31d4ddae1ef14b3a08c6f',
  sha256: '0f8bfcb92e93adc7f93e759d53a312a1efc96fccb5d4129a9e07ac4e109362b2',
  sri: 'sha512-4ktczXWPwvUlokJamDHtj7sg7Rzb9bfyVTpcFVLA8ueKLPVz1tNVarIeiZr5ds3nogxblHZ1AJAZbSS6aXkaPA==',
})
export const publicRoots = {
  './rpc': { types: './dist/rpc/index.d.ts', import: './dist/rpc/index.js' },
  './rpc/client': {
    types: './dist/rpc/client.d.ts',
    import: './dist/rpc/client.js',
  },
  './logger': {
    types: './dist/logger/index.d.ts',
    import: './dist/logger/index.js',
  },
  './tui': { types: './dist/tui/index.d.ts', import: './dist/tui/index.js' },
  './store': {
    types: './dist/store/index.d.ts',
    import: './dist/store/index.js',
  },
  './fs': { types: './dist/fs/index.d.ts', import: './dist/fs/index.js' },
  './settings': {
    types: './dist/settings/index.d.ts',
    import: './dist/settings/index.js',
  },
  './claustrum': {
    types: './dist/claustrum/index.d.ts',
    import: './dist/claustrum/index.js',
  },
  './setup': {
    types: './dist/setup/index.d.ts',
    import: './dist/setup/index.js',
  },
  './commands': {
    types: './dist/commands/index.d.ts',
    import: './dist/commands/index.js',
  },
  './auth-menu': {
    types: './dist/auth-menu/index.d.ts',
    import: './dist/auth-menu/index.js',
  },
  './routing': {
    types: './dist/routing/index.d.ts',
    import: './dist/routing/index.js',
  },
  './quota': {
    types: './dist/quota/index.d.ts',
    import: './dist/quota/index.js',
  },
  './pi-slot': {
    types: './dist/pi-slot/index.d.ts',
    import: './dist/pi-slot/index.js',
  },
  './opencode2': {
    types: './dist/opencode2/index.d.ts',
    import: './dist/opencode2/index.js',
  },
}

// Build-only destinations share one producer authority. Consumers cannot choose arbitrary payloads or paths.
export const embeddingProfiles = {
  opencode: {
    outputPath,
    publicRoots: {
      ...publicRoots,
      './routing-accessor': {
        types: './dist/routing-accessor/index.d.ts',
        import: './dist/routing-accessor/index.js',
      },
      './quota-sidebar': {
        types: './dist/quota-sidebar/index.d.ts',
        import: './src/quota-sidebar/index.tsx',
      },
    },
  },
  core: {
    outputPath: 'packages/core/src/common-auth-embedded',
    publicRoots: {
      './store': publicRoots['./store'],
      './fs': publicRoots['./fs'],
      './settings': publicRoots['./settings'],
      './claustrum': publicRoots['./claustrum'],
      './commands': publicRoots['./commands'],
      './auth-menu': publicRoots['./auth-menu'],
      './routing': publicRoots['./routing'],
      './quota': publicRoots['./quota'],
      './pi-slot': publicRoots['./pi-slot'],
    },
  },
} as const
export type CommonAuthEmbeddingPackage = keyof typeof embeddingProfiles

// The expected archive hashes are fixed constants, not computed from an existing output tree.
const canonical: readonly (readonly [string, number, string])[] = [
  [
    'auth-menu/accounts.d.ts',
    5145,
    '581ce15f0fcb2c7ca091276bd8e365d1638ba9b30ea3c3e0246e5be48ff44dff',
  ],
  [
    'auth-menu/accounts.js',
    15426,
    'a3101cdc5c971119c382fb74ce563bb24e1a996ebe3d6b06037440b55d2fd6ed',
  ],
  [
    'auth-menu/ansi.d.ts',
    1275,
    'ff3d391b2f62521afc6cd457a7a08b877a7d380b4c5c7224bb03f9c6f3aa7783',
  ],
  [
    'auth-menu/ansi.js',
    3475,
    'c751bb0239db4e32fcb636a8e9fe9b11e4602eed04858d4ae39ee79bf4f3cc3c',
  ],
  [
    'auth-menu/confirm.d.ts',
    385,
    'c2d6fca7c21fad42777e36014bbd776eeb4b454410214a7db4bfbd9f80f99101',
  ],
  [
    'auth-menu/confirm.js',
    746,
    '78e5d0a0d7c3ff86652b1388e5115486c34fc6198e262880956efc9ebdb55bfa',
  ],
  [
    'auth-menu/doctor.d.ts',
    2012,
    '2c0394fa76652d166edcbc46c996a0a39d45b11057943470cfe3d4019e0b2e5d',
  ],
  [
    'auth-menu/doctor.js',
    2982,
    'f36b95f7c1366f6fbadb3e157d0e6686171a6db062bca5ab6b4fbee0849658d8',
  ],
  [
    'auth-menu/index.d.ts',
    1452,
    'eca90e9bb04eadcc00c33aa3ef9d01b5b77fefffcdba0624af2f32d03e45e3f1',
  ],
  [
    'auth-menu/index.js',
    1007,
    'b0265ffabcaabf253d12b3735c985c647f1b8f86d2d94448f83e34d77f652ed4',
  ],
  [
    'auth-menu/login.d.ts',
    2080,
    '059c952d50b86007a48dc53fefbc600df8708d84ee203942f1bb0f9262b67542',
  ],
  [
    'auth-menu/login.js',
    4283,
    '7df6059976bad7bac619ee3f593cce57eb05b818d9df6c6fba03f7b9e2505d94',
  ],
  [
    'auth-menu/menu.d.ts',
    2209,
    'c3c53c1fa7e965f7183d02fa49b1d8378e7c31ffef35f83776082251fe4c6151',
  ],
  [
    'auth-menu/menu.js',
    2948,
    'acc8dea7a79533d01ff8332427d24e13b7c96210254864985f9a51e41406e9fc',
  ],
  [
    'auth-menu/opencode-v1.d.ts',
    2487,
    'fa485357ccf2e2d53a39801714b97cb0851ebb85b62e635c0b5f0c7c58ea1f5b',
  ],
  [
    'auth-menu/opencode-v1.js',
    2090,
    'd21c95a7acbcb9ea9abe15aaff8860272c98356a0143d957c52f58beb1f228de',
  ],
  [
    'auth-menu/select.d.ts',
    792,
    'b8ab301b531177d7a32e36ae58fd6f37e5e1250ad5bedc89c7d5513a298b7bbc',
  ],
  [
    'auth-menu/select.js',
    6873,
    '4675a8072c53341b6f0e13351271ea8d05381fef5cf7970706f04fe84d0d9270',
  ],
  [
    'auth-menu/terminal.d.ts',
    1747,
    '484080f56f6d219e6cca0e1027925bbf8cc1a8de35d995c88d4e13ecb230fd9f',
  ],
  [
    'auth-menu/terminal.js',
    594,
    '134d4950e10d5cd67fd28dba7af51f67e801e719d40b2824bf48e8dde55a1b7b',
  ],
  [
    'claustrum/availability.d.ts',
    4518,
    '4058e6d0797bb65f9343db405901b1b0d9e4748edcf8eb73dd81958240a436ad',
  ],
  [
    'claustrum/availability.js',
    5144,
    '420035219a849941213e9f514cc05081f9244df8ea583bfca0957cdbb42d32ce',
  ],
  [
    'claustrum/client-options.d.ts',
    499,
    '196df2f76d53eb75b6d6bfc613abbb53e3bef3b934179160758405827fef44aa',
  ],
  [
    'claustrum/client-options.js',
    852,
    '19bd32cac65b55a6809e85df35d18580c217e88a2405ad1001df9357bcb426e7',
  ],
  [
    'claustrum/consumer.d.ts',
    16437,
    '4405356dd43bbf1c14fc2c0a4ea907624379315c41e4b53f6a8bd75a356a9e5b',
  ],
  [
    'claustrum/consumer.js',
    45784,
    'c5ec8ea8c1a6794c4a351934a1668a8c90597435f3919a05b05b65958586cf4c',
  ],
  [
    'claustrum/custody.d.ts',
    20613,
    'a2b0c97f5243672d0742300811778b5ea5e3b9fa111869aa201fccf19c92e9bf',
  ],
  [
    'claustrum/custody.js',
    55460,
    '1a400241613e01d10ffa8e45d17de238743118cd92ccf772c8e1de6456d1103e',
  ],
  [
    'claustrum/enrollment.d.ts',
    9931,
    'cdade6fae37199c34f800b490ca03f1889e90846e125093ee212e27f652ff058',
  ],
  [
    'claustrum/enrollment.js',
    42512,
    '107ad9e4880b18b05f28ba084bf83c36b84d9b70128c0660bb452ec365f83c33',
  ],
  [
    'claustrum/errors.d.ts',
    1163,
    'a6e5ec8be3ae7160b78456e642b440494604c2e2cdc987550744521dc873fb40',
  ],
  [
    'claustrum/errors.js',
    199,
    '1d8a016bd08789154776174c1251f3a3c9b8b392b883040591c530564afd2ace',
  ],
  [
    'claustrum/host-slot.d.ts',
    1990,
    '1366b66f93ac7ce3410947771ffe05494d1360c52da9c525109c73be8fc425e8',
  ],
  [
    'claustrum/host-slot.js',
    3252,
    '59bd24af8dbf5d923750b6e2fb15de2ce8a59aa59e11a6740527e50d5f7f93d6',
  ],
  [
    'claustrum/host.d.ts',
    571,
    'd427d1fef429aca0f593c91fb4e287e0710ce2abcd63ba213a61c074e4316256',
  ],
  [
    'claustrum/host.js',
    4920,
    '89c3208bc94996c536a91492b1272aa7a724d658f8359f14d2f471adc873ae09',
  ],
  [
    'claustrum/hub.d.ts',
    10053,
    '661fec4bfa3cd3cb340ec70b603b560fdc3522e3a62367c9f88fa0d72ed8000c',
  ],
  [
    'claustrum/hub.js',
    49855,
    '88a888daffa3cefdc037b353ee6ca05cef06ceb425a8eebc70d68eb304f87405',
  ],
  [
    'claustrum/index.d.ts',
    5140,
    '0002b27d76690c13e480f1c8c992f241fba4d191878d80d12d5771af358cefe8',
  ],
  [
    'claustrum/index.js',
    4250,
    '909bc14aeb16f3f9dedc47e7065b506eefa080bfc9a10ce6d9b10602fc206d60',
  ],
  [
    'claustrum/insula.d.ts',
    5475,
    '4377a8d86f2e58eeb66fe3762ad2e83dc824b9a2fe9ac917caad644acc0fd6c6',
  ],
  [
    'claustrum/insula.js',
    20355,
    '33d59e7c4aa7641252f6caa5255332d962815622d0a23751c393b60ae220130e',
  ],
  [
    'claustrum/interlock.d.ts',
    1639,
    '458e8fd709f790d4a3ca51125cf9aa72e21d7ac957212945fcbc617398ee05b6',
  ],
  [
    'claustrum/interlock.js',
    1267,
    '031b95ccc3b3779ddb3be78278b29d6b2a741fc8217443a610ad2f98fe33ef33',
  ],
  [
    'claustrum/inventory-diagnostics.js',
    855,
    '8137dbb76b09078dad567b8b1d937b2e3bee909cafb5de431127426e398df6ab',
  ],
  [
    'claustrum/quota-writer.d.ts',
    1874,
    '63191f154cbe405df8a69ab31248fd0ac4ee9e91639a8d43c5441513b6e7a2c4',
  ],
  [
    'claustrum/quota-writer.js',
    9238,
    '167621028731b9161af1e121c379b950504594d94c2345665d8ce0db02e87fa1',
  ],
  [
    'claustrum/roster.d.ts',
    16764,
    '9f749800182ef1bd69dc1362fff7e1fff64f08e1e9085cb3799ddcd4bd095049',
  ],
  [
    'claustrum/roster.js',
    44309,
    'c37fabbf48faba141f2ba93d7923836dea9fcd0bb0c5861449829a43adc21a0b',
  ],
  [
    'claustrum/shutdown.js',
    1270,
    '6ccb19ab5e9bb84a978cb47a32b443abe432b4edfe69a318e45bb404ef75c45e',
  ],
  [
    'claustrum/usage.d.ts',
    1465,
    '8ca728cf829534ee4cb5d5792ad3a43cf8126169ca90e3cac3ca90f770aecd0c',
  ],
  [
    'claustrum/usage.js',
    5632,
    '1616a78ab8dbb82e5d714c08ed2094670c947376c090c353e548d4aa9b5a8169',
  ],
  [
    'claustrum/watch.d.ts',
    5760,
    '54f088f0e6c863d75295721700a423e682bfd4a6735e02a03556b2faa379d991',
  ],
  [
    'claustrum/watch.js',
    9269,
    '02d506ad44c6284635924e759414de0fd1eb2cb54324f172d7c831201ab06cd0',
  ],
  [
    'commands/builtins.d.ts',
    5879,
    '900c3173785317bc6cc7241c60de63c0114e85c34fce5b0367ca9aa93c255d0b',
  ],
  [
    'commands/builtins.js',
    30054,
    '40beb52bcdf1f798a750e7ab36aa8bf47d29a3cdfec599355f3ca89f9b9b1b79',
  ],
  [
    'commands/index.d.ts',
    1121,
    '8d95eb112dcd35f8bb87b87b8947c856958b96ccc59cea36384bc79d027f9d94',
  ],
  [
    'commands/index.js',
    337,
    '1fbda89803e0ca21bd3e2f4ac01e5303b8858409e63467477ca4d3904bd16c53',
  ],
  [
    'commands/menu.d.ts',
    3370,
    'ba6144129077fb1af9a534090848239fc56844115b55e3f25e81572ca9088655',
  ],
  [
    'commands/menu.js',
    14458,
    'd0942868690d99447e6ea9eafa12dc732b8949d53debd4f96b489db712a8d2a0',
  ],
  [
    'commands/model.d.ts',
    8262,
    '1729f8353731eee54732a2d6695b2ac0926d8b26513e57deb07687257bcebe57',
  ],
  [
    'commands/model.js',
    664,
    'ec1ddeedfda381d54ef3a6f3a2ade25622efd03233ead2545dbcab860ff024b7',
  ],
  [
    'commands/pi.d.ts',
    1061,
    'bd63b8b9118610fb8cb18d370cc154d3ef3cf3eab30c6d2c4398e3afe78f06c8',
  ],
  [
    'commands/pi.js',
    8194,
    '16bf28350d273af67ceed074ebf89af38cf5e8f32d2869a3a77d80488e4400b4',
  ],
  [
    'commands/seam.d.ts',
    3468,
    '29b3a6ec6fdfbf27ef54b7ad5d268c62b1db91d0817251bf0f5f365fb4725506',
  ],
  [
    'commands/seam.js',
    12344,
    'cc29654f24bfc653fc010d83197da2ad7509eedb9cc26fd24cb1d80d0c07dddb',
  ],
  [
    'fs/atomic-write.d.ts',
    1465,
    'd2117894a4fe94d3786dd7a126bce1d72748ba4c8f5838bcb880607b376886c4',
  ],
  [
    'fs/atomic-write.js',
    3662,
    'dc757d18b847c77261e9b76415d688483c190fffa75355b886ef7c5bc1f80edd',
  ],
  [
    'fs/canonical-file-path.d.ts',
    1031,
    '0a6eaccfe5da6a37cbdeab013cc8ed507c396822a2df7113c42d0b5072d9ea22',
  ],
  [
    'fs/canonical-file-path.js',
    5771,
    'a76c78683fd44c8d74a0d5867c8ecf30bf781f86b3c5d34382df4bc7ecd11077',
  ],
  [
    'fs/file-read-cache.js',
    5495,
    '6951b55036f40a724b09acd968d41a9bf06252e3b39e145a654d72cc2fa88539',
  ],
  [
    'fs/index.d.ts',
    762,
    'ac57b64aee0f4dc7fad85ed183c183dcebf94282ef02e2cbd7fd4bf33e21d2a5',
  ],
  [
    'fs/index.js',
    951,
    '1cb7fcfaad4299c4276310b53724c87c76c636d87720041c37c6b8b56bd5695a',
  ],
  [
    'fs/lock-constants.d.ts',
    324,
    '9ca698c0839bf00a57f6a82d754a3f95f09cbee1a9f364af3c33945a94b97ebc',
  ],
  [
    'fs/lock-constants.js',
    336,
    'cd60090325fa8c4c17dddfc216a4ed326f2a6e48525e724a4dd260bf88041231',
  ],
  [
    'fs/lock-record.js',
    2253,
    '18468ed6c58d8a989164b566c3653dbeea0d46b3031b49bc8f23bc4028ae5ff3',
  ],
  [
    'fs/private-files.d.ts',
    3632,
    '5d8cabba3b26becd458e201309802e57dffa371b1026468a06edf770ed4f0a4e',
  ],
  [
    'fs/private-files.js',
    15526,
    '8456644c921d76d1946c9c04a6784308dfbc4c22be19d88d5b15bf629d5f4226',
  ],
  [
    'fs/refresh-file-lock.d.ts',
    4268,
    'eb5d743b543dd6dbfe228b19db6f0e39540d085fef1344d426ec937f0073e5d5',
  ],
  [
    'fs/refresh-file-lock.js',
    53833,
    'd0fdfeea75010557b855fd4ef09e411fdd70677d21e75fdde67ef1d68b080804',
  ],
  [
    'fs/settings-read-cache.js',
    878,
    '469749dfcf8309005b28ab3266eb1017b17cf75710b81006c2b6ac1d156979c7',
  ],
  [
    'fs/with-lock.d.ts',
    2205,
    'b4437e9e838b0185424ebbf61828c7a25260e978cbbe9fc4ebf497f2ccce820e',
  ],
  [
    'fs/with-lock.js',
    4139,
    'a068da114b7f5e49feace8d9cb6b2b09a4ff1d4f1b9206c63436b84f4db22922',
  ],
  [
    'limits/activity.d.ts',
    1214,
    'edb451da927d31d9c33f2a8f0197f9e7236f2062bdd938a6fc208aaa0a03c3ec',
  ],
  [
    'limits/axes.d.ts',
    3231,
    '42441dd932b966cf53af4e96edb7bc38f53bd7eeac4e73edd4dcc7a3a64d3bc5',
  ],
  [
    'limits/decide.d.ts',
    5408,
    '9b1d16185591e9a35d1bf2e5353b4418dbd705dcaecd65fae6002b5d22a2b92f',
  ],
  [
    'limits/duration.d.ts',
    354,
    'cc3ab6a967a43ae56c9f857e11251b4107cdd2752db4490c3289f5e8fe7c9228',
  ],
  [
    'limits/families.d.ts',
    2565,
    '8d4f3cbdd4a3ad62e099419d568a3ff72c4ba22816851bcf0ad4669a24f8f8ca',
  ],
  [
    'limits/hold-bounds.d.ts',
    203,
    'e99fce5cb49ca73c93acab170fd24b964d170b001ee305db2a8640fc231af5fc',
  ],
  [
    'limits/hold-bounds.js',
    197,
    '1917a0766676cf2fb9b127ff51c613e8295e65bac81e60f3f07279e309cec073',
  ],
  [
    'limits/marker.d.ts',
    3133,
    '40f93e81083aaedd7e590ad6e3423d7231193aa6cd9b8feea9e08b07a0756f2d',
  ],
  [
    'limits/request-history.d.ts',
    2872,
    'c9591e8472720dd7abdf05c91f3887950ffddea479d25428178e23e95ab0ad6e',
  ],
  [
    'limits/scope.d.ts',
    413,
    'dc724c6a8762189641b373ffa532fc9cc71836b3e1bb9078c2cad852bf56be3b',
  ],
  [
    'limits/signal.d.ts',
    1540,
    'dc139792b84a9b90dabde66900b3707acf8a9b65f593d33ad703b052d8ba7d8e',
  ],
  [
    'limits/terminal.d.ts',
    2566,
    'e4e858b0bf90b4480340ec8bb38ca53b415f60b4dd8062303614242fac151e5b',
  ],
  [
    'limits/wake.d.ts',
    1041,
    'fccde9af8653e934f3544e42b153c8296627bd88b0eed22be8f0095c8a27f4ea',
  ],
  [
    'limits/wording.d.ts',
    1172,
    'b513404d8308603b19983d1922f51a1a348b03f15bab859cdb70823fecad103e',
  ],
  [
    'logger/capture-sink.d.ts',
    430,
    '20c88825e86688f16b6c1cd38c56980dacb66778b891ffff436348aeaa4a3849',
  ],
  [
    'logger/capture-sink.js',
    249,
    'b582535e350e6683f3de2cd1e4147f893afcb739f747f2bd1f713aaba513d604',
  ],
  [
    'logger/engine.d.ts',
    4612,
    '48e339153dcd7f5389ce9c10e4ad4a06066bcece866d62c70c0fa39f87f0bb1a',
  ],
  [
    'logger/engine.js',
    12539,
    '03d858547caa2e6f0e9c36759f11f442dfd6c11a20a6714eae35dea832f1444f',
  ],
  [
    'logger/index.d.ts',
    524,
    'aed1dff9371ca9fd2d3da44ef89a83d6df96274746e18a87058c8551db5a3a9d',
  ],
  [
    'logger/index.js',
    261,
    'ea9861f27c73b0194287ead55622b2a16cba3cacb90ad87e4b60e3bd0cb850c3',
  ],
  [
    'logger/redact.d.ts',
    474,
    '4a74e923b467320e26426f21ed88c8f86ddac42b39acfdbf3e64f97584d132a8',
  ],
  [
    'logger/redact.js',
    3989,
    '32c85066ec28d52043c9c0b56a363fe4d5b01159dd369796353edde360472f10',
  ],
  [
    'opencode2/errors.d.ts',
    1298,
    '14d126de16a9b787108fe3a75ed1effdc09261cad42a89b4917984333e42c600',
  ],
  [
    'opencode2/errors.js',
    483,
    'ae976bd2419bd289f5a40952e0ca9f2a50fda66ae0a70995f66b931731079463',
  ],
  [
    'opencode2/index.d.ts',
    1427,
    'f4dbd3a12f118e71930544dd5be726b83bfcae10ee1af09b7f5e9c9887bccc1e',
  ],
  [
    'opencode2/index.js',
    569,
    '460509142922d2c5fa3da41fe024f68b75b584241cd5aa8edacd3975897ba44f',
  ],
  [
    'opencode2/install.d.ts',
    4330,
    'f79c5cc56cc63cbdc958ddf414905ccdc308791c79b82465d3fd4577c6860ed7',
  ],
  [
    'opencode2/install.js',
    88783,
    '7e7cd2d0785f728dd9b059d09163ebbc6e3941a04c1bbcfc218e2538805586bc',
  ],
  [
    'opencode2/integration.d.ts',
    5337,
    'd2a152c1c3d43548f0fe45404e13c940069c436f0ca4e06d2a46472cd1a547a4',
  ],
  [
    'opencode2/integration.js',
    6674,
    '4a06e160f1155499263a35759403a4b32cb615e165fd14b9176eb6c3906aec62',
  ],
  [
    'opencode2/sse.d.ts',
    617,
    '8719ebdd486bfb73ca143555e5c131538dd0dc987984cca821c5b2dd8351d262',
  ],
  [
    'opencode2/sse.js',
    1794,
    '19cde808e9d3d412a12c9fdad35015e233260f5b1ee6bcf4ce3c9c6321d77c30',
  ],
  [
    'opencode2/types.d.ts',
    36412,
    '1feb1d9eff2b41d0577c5a767fbc439c0f8253c5acb711152f065a74097a42cb',
  ],
  [
    'opencode2/types.js',
    187,
    '7fb83ebb823b1049aeced3c0c6e191fb8366d532233111dfbab84a3a8b4d425e',
  ],
  [
    'pi-slot/index.d.ts',
    253,
    'd095c841ccfdf0d40665409a03c459e1143ba39d7dd9f9ad4ed424592ced3e26',
  ],
  [
    'pi-slot/index.js',
    161,
    'd12cf2c6d6ee31c089955de1ef7d6039afbe08e7792e1702fdf83cd10d8a084d',
  ],
  [
    'pi-slot/lock.js',
    8420,
    '533de03f6b53624301e75565b7d677382acec3c9eda9cfdb7265a0e868aaeb82',
  ],
  [
    'pi-slot/slot.d.ts',
    2135,
    'bf45905365a9f9eb6be3e54e845420a3b22de479c51fe1c5c8d5009468a2f9b3',
  ],
  [
    'pi-slot/slot.js',
    12323,
    'f7bf6aada7b772b3e7214a7fbe3d3bb993307905041b31ad712e608e4c3f3636',
  ],
  [
    'quota/codec.d.ts',
    680,
    '90df78d95659c8c08160bbb69a67c3e4b1ba24dc7300f1919625798eed01bb7f',
  ],
  [
    'quota/codec.js',
    491,
    '4e496ce03a8a23536b467168f1dc6a7ceffb06d00ae80cb8a8868f311b2f3a8a',
  ],
  [
    'quota/commit-interval.d.ts',
    283,
    '8b1d8b541a382d1ce366d65d9845e9d3848445cf075751b68ad963fb660ee04a',
  ],
  [
    'quota/commit-interval.js',
    864,
    '3281afb6df69d83a7c5898e1163287f34104068ddd4085b7460c4bb392967491',
  ],
  [
    'quota/format.d.ts',
    5821,
    '7ea909890e6c67119bba4770e45367f851d7bbabea155ae265cb4fc0204653ac',
  ],
  [
    'quota/format.js',
    19243,
    '4ca8b276f5e4a712c12336f315177d291b59244e19d6771f4b5c0740c8f72f57',
  ],
  [
    'quota/index.d.ts',
    1107,
    'bbc90a42ee076209b368a3ffd477b0554dbe86da63c7e345cd3515b8ffc8950a',
  ],
  [
    'quota/index.js',
    545,
    '781024edb9aa55a4cb88dfd0657abe569a1d9d15ac2b9a4a90456499a21a85fd',
  ],
  [
    'quota/map.d.ts',
    3876,
    '95a8545c91726fecad46289ffd7fb400b62c376bfbc44477348ae30efe2ee853',
  ],
  [
    'quota/map.js',
    6610,
    'c25cf67edc7d9cdc697d8956181d55cd13e823bead30c6acc82477c8222eb1df',
  ],
  [
    'quota/merge.d.ts',
    2289,
    'd19d160aa54c8817b83a18d1a82c0f5b9ccb0e7f6f501cd2a3f119f11140fdfb',
  ],
  [
    'quota/merge.js',
    8812,
    '56f1b84bdad19324e2b7096c88b31694df310f4ef678647fbcb8b853c524d391',
  ],
  [
    'quota/pending.js',
    1876,
    'e757a3fa9f8440190668c6154468a5baec8a84e20d6c831a6d7935c3b9bebe29',
  ],
  [
    'quota/projection.d.ts',
    3867,
    'cb389a4cbb53835834378c357e024138156ef3be309644b8ae7b93400491f9d9',
  ],
  [
    'quota/projection.js',
    6661,
    '3fbbf68f8dbd6f9093eecf02aefd88c8042ef7f67cc4dd002320c700cb1d2bd0',
  ],
  [
    'routing/admission.d.ts',
    3170,
    '885ea5510ad881077132a25d1c68c9c8fdcaaa66f29642983d37a667ea99d620',
  ],
  [
    'routing/admission.js',
    7225,
    '8302e1fe51e44026c6ab6f611bb698d47f2fa05178ab75c257d8f15eda9e42f2',
  ],
  [
    'routing/index.d.ts',
    1010,
    '96645df1147731d33dcecd1dac7fa6114e3ab28a1c81acfcd2da03908bfb4b45',
  ],
  [
    'routing/index.js',
    449,
    '96aec45dada2d89f9fb581821f9128d1cf5c73b88b57fcad30c480de2cd3fcc6',
  ],
  [
    'routing/ordered.d.ts',
    2251,
    '41ca3aa1306405a7eac565bf6438c9aa9cbdc3411f8918cdca9435d22128edca',
  ],
  [
    'routing/ordered.js',
    2639,
    '1a47cc5537a89e6091f28db6220f70b62be80414898c7b206fc2ac75df97b30c',
  ],
  [
    'routing/pins.d.ts',
    1227,
    '4d08614e90a27f6666603ca41255d16213abfd8b92861e004ecb92529761705a',
  ],
  [
    'routing/pins.js',
    1531,
    'ead17b2482ba84cd641b4e7ae1a6d2eecb3473feabe5a2b6776b29a87dadc612',
  ],
  [
    'routing/sticky.d.ts',
    7063,
    '5634082a14c318d80db1eb539c1120c5a5a28add98150f9cc8a0583fa418c92c',
  ],
  [
    'routing/sticky.js',
    15227,
    'c5bb36051f8a43542de7981f9d1dd0073cc49f5f2b0c07f009b1ab2c9783c590',
  ],
  [
    'rpc/client.d.ts',
    241,
    '42786d690c2e7c264e9476b979f3502810ff3724f2136a013fc5bf7b4efb9150',
  ],
  [
    'rpc/client.js',
    85,
    '982d65b56be71c69bf9c4e74d32257394aee022324bd673655405c6a4e381e26',
  ],
  [
    'rpc/index.d.ts',
    603,
    '30cd1c8dfe8f0fee79139e72c376a3e1da0d98284ce7549af5fc1e7a97b7f1df',
  ],
  [
    'rpc/index.js',
    308,
    '26d0da9478fb8e7f10939321515388cce283070ea9b1df3132c74350c7a2b435',
  ],
  [
    'rpc/notifications.d.ts',
    3333,
    'a635624ced52a0a747ee7df1576bf9249a69a22c7c19cff827a50624b246d666',
  ],
  [
    'rpc/notifications.js',
    3786,
    '80fa1e961293ff0dcbba6e1e2264d765f8a7a92916028fd7e21245ac68902171',
  ],
  [
    'rpc/port-file.d.ts',
    2293,
    'e4b3574f71fa5a497b1d806913d19811e0baa0cc107165b4b99533453396484d',
  ],
  [
    'rpc/port-file.js',
    10758,
    '2c497513d8a3f185f17e55633b50883f633421cbe12305e0c46f86b6b820d9f2',
  ],
  [
    'rpc/rpc-client.d.ts',
    1719,
    'c51f2fb15e862f948c044a83790a9395f4e0638ff0e587bafa7b4a840fccdd62',
  ],
  [
    'rpc/rpc-client.js',
    11857,
    '91c0a264be7e080c50f90126ab0ed457398dbdb68349a5edfccc1cb61b654e30',
  ],
  [
    'rpc/rpc-server.d.ts',
    2676,
    'cd60d433c1d0d763544b7ee5c78f905bfffb332bc2622586971b90f8e37dc27d',
  ],
  [
    'rpc/rpc-server.js',
    14282,
    '658fc7e48f327037bbb5e4e0b750417426865b06f08914cd2d775fe7f34bd8b7',
  ],
  [
    'rpc/server-registry.d.ts',
    1417,
    'f3f17f8b4bf1ed662df2139f59d6a8d2cdd738f51fcf4c13e9634abbc749a9db',
  ],
  [
    'rpc/server-registry.js',
    1617,
    '273f1818a1b8cea0353a1334ead1aaff84e67825f9df9e25b0206bb27fb9e51d',
  ],
  [
    'rpc/startup-sweep.js',
    1356,
    '674fe3a16b48b3c184273d7bc55531b83e703b6aa32f2413aec98a50f0dd1e30',
  ],
  [
    'settings/define.d.ts',
    1744,
    '60cad56d82cd806425e2a1ce89d2c8aaad4a533c81e475d3a0cb1680e7b50dd6',
  ],
  [
    'settings/define.js',
    2948,
    'e29a12e53013863a513c604e898bee7b10c378a88a66cf29cbb7525167e9b9e9',
  ],
  [
    'settings/descriptors.d.ts',
    3322,
    'ca10623f8a58199853fc5db2068a7e6294fbc1ffe8917a5945a1dfd83eba3d1c',
  ],
  [
    'settings/descriptors.js',
    3185,
    '4d31aaeb667cee2d1abab39a7fbcd8b018e0d13a12cab1da5ad68e1944f5f551',
  ],
  [
    'settings/edit.d.ts',
    705,
    '12c877c921cdd0ba40948e558afedbcf2ee5f8ff8708908bed9b55a5c1e7800d',
  ],
  [
    'settings/edit.js',
    11102,
    '0c406bedbe6b9fadfceb872e9136cbde658d3c28543812ff8ccad31b484019f5',
  ],
  [
    'settings/fs.js',
    624,
    'a6ce13d630aff0bda53c2672535bf234ca853213c816a5dc067cca648d6a2eb2',
  ],
  [
    'settings/handle.d.ts',
    2348,
    'c78dd1ac693175f3ab975a0b04243166b3cd592b55fb74befce9843124de2f30',
  ],
  [
    'settings/handle.js',
    10314,
    '5c0f43f48dec650d63ab2691295b69451e13b52fdeed7d69eebf4044e82a5d06',
  ],
  [
    'settings/index.d.ts',
    987,
    '23dff586898ffb2fa2f95597518e82ed9c19b1a6e5ed4187dc01675eff67f4fa',
  ],
  [
    'settings/index.js',
    452,
    '3afff83fbc442c59d551b7a245d18be938e0d0ad2f416f3e068202282eebfe49',
  ],
  [
    'settings/lock-errors.js',
    819,
    'ffb2e85666b4d186c092defcd034c56dd24332888cd159153ff8c82117ff8ced',
  ],
  [
    'settings/move.d.ts',
    2365,
    'f5adcef98ec04f0e573699bcc5b6fb194749f13a80ff27f2aed1293e009b115e',
  ],
  [
    'settings/move.js',
    14491,
    'f49af6197ee044cddd51ce9269ca465a2c72cd3da683a597fa235f1356718998',
  ],
  [
    'settings/parse.d.ts',
    1080,
    '2d6532a2b4c6ef28b0980218611816638bb01aff19f125a119b95f955bfc1b3b',
  ],
  [
    'settings/parse.js',
    2260,
    '72464ec959df83d89d710a535f676ff73f52882332413207f5e8c5c521eb69a4',
  ],
  [
    'settings/paths.d.ts',
    496,
    'b5203035312c328a61d89f2dc5823df44ab36e277d2b483d2acad37fcf7b121b',
  ],
  [
    'settings/paths.js',
    2078,
    '0e584af35ef7153def080f01ffa3639dc4fddf940e0298801632010e94b62dad',
  ],
  [
    'settings/refusal.d.ts',
    467,
    'a62477453f51e6b5f041026560caeb14db6cc67af49c618e7ed0f20b8588b7dc',
  ],
  [
    'settings/refusal.js',
    389,
    '58fdc6db1a1d92e313920f690c056ae250ccfb30f745a4b61eea381c688d012e',
  ],
  [
    'settings/resolve.d.ts',
    1162,
    '949051418fc22101a2a155439c9c40adc844d87e26456a964b00a33065c3691b',
  ],
  [
    'settings/resolve.js',
    2444,
    '422d3e03638d1bf0253508b774267593c7457737cc3b36a8b9b5a02d273f55d1',
  ],
  [
    'settings/schema.d.ts',
    924,
    '1da25582cc2efa38161b73248aa7d069059782cfe7900b371036c09f11156564',
  ],
  [
    'settings/schema.js',
    2886,
    '32723a2e7cdee1adea22d5f997ab8a0c8b1edf59e4b3f44517a4fa304b68b6b0',
  ],
  [
    'settings/snapshot.d.ts',
    1085,
    'c522fc67ac406a58a766c709d213031eaf669f300f12eb7faaa0e4ae0cc50d18',
  ],
  [
    'settings/snapshot.js',
    5923,
    '353437b45c3b96f3df6d64de05765acb2e4da54b6ac9d293fcd5ccbb6517ad3b',
  ],
  [
    'settings/update.d.ts',
    898,
    '7eb0cc79a73b50732d3aa2408155f015bef7a3009a0d5b401de90cda60b11237',
  ],
  [
    'settings/update.js',
    7328,
    '054cb75462fa480fcd5a8d1be8df3964776db99f21edd038157b0e60f31a8ccb',
  ],
  [
    'settings/write.js',
    3735,
    'b19dfba5216a186f6b57197861336643e9b621a0ceeb53aa16b685b39c5ff51a',
  ],
  [
    'setup/command-error.d.ts',
    1541,
    '442aa57b042c7a7b707468665a555f26a403ab985238a72f1d21df2e0309a30d',
  ],
  [
    'setup/command-error.js',
    3530,
    'cc2ca158ae00fa345f03e555a198be468e4e9838247c7ca7c3519cd283de8d48',
  ],
  [
    'setup/command-runner.js',
    5843,
    'd7f745555acbdd67a63049efcdb59e3daed7c7f68302baa65403315a14e2da6b',
  ],
  [
    'setup/command.d.ts',
    340,
    '65205bfcb3b240600a89c917b48154314115f5abef6ba1840024f2ca9711c79c',
  ],
  [
    'setup/command.js',
    17853,
    '5ca1f01619d955dfa3f5ed84f4015dfb003793f34ed80b26401b4ae9a5f7371d',
  ],
  [
    'setup/config-write.js',
    3684,
    'd717d223522e708217888fc0e5e75fb50cab398dbe249754ecfc276519d58536',
  ],
  [
    'setup/detect.d.ts',
    498,
    '81e4f3d636f69d1d7e19f8db90cb6e3b7efe5434c26d8f6354033e03b59ee584',
  ],
  [
    'setup/detect.js',
    8162,
    '61330a14fb709c671cf8af24f6f4e547c48990d4b307c489bb396bfb0484ae02',
  ],
  [
    'setup/enroll.d.ts',
    2404,
    '3b5cd16579c2b6a830508a28f4217b8076a4846faeabcd844d6c4109379a8391',
  ],
  [
    'setup/enroll.js',
    10204,
    'b2bf96e7af9f0d04ec654f7821bcfc6cf149d86779b680d9791b99fd82198c51',
  ],
  [
    'setup/enrollment-access.js',
    4972,
    'cc0c55a355f3df465db85d564efd78f6e0f3f58ab45594675ffa7d0a711bfe35',
  ],
  [
    'setup/flags.d.ts',
    1975,
    '8475bfc500aaaae2ccc4f6d6a90be029911c88082e1f6fe646d9a02e24aecd3c',
  ],
  [
    'setup/flags.js',
    4610,
    '6c424773289587568500e53a76e7a64074867bab6e97318ff9b619b93c694bfb',
  ],
  [
    'setup/index.d.ts',
    1034,
    '35e99cefd131473a7eaab95e0fc13ef371ea6a1fbf3857c1317f08000fcc3c10',
  ],
  [
    'setup/index.js',
    658,
    '218409be186bc7e52d0606699502ccb272f024676018a1d1835a45573e2ea787',
  ],
  [
    'setup/paths.js',
    1525,
    'bb54651fbc3ce12fe6173b6162ec72ff8f969e2b3a6064766e35c906e78e4c08',
  ],
  [
    'setup/process-fence.d.ts',
    2699,
    '63ecbcd232c70547f168156e0bff44d3a1b9ecfd746e1a16dd8c84db112f637f',
  ],
  [
    'setup/process-fence.js',
    16615,
    '008c119bd1cbac550370933093c89c0c8020010239b71d9407dacbb8d6125cd7',
  ],
  [
    'setup/process-guard.d.ts',
    474,
    '61a878c9dcd34adca08d2dbfa9a4e9b697d8982084a9f6534bae9f9cce2414fe',
  ],
  [
    'setup/process-guard.js',
    1050,
    '8326c61a43fbc56929eea0d6a6710b3f227d6b2d6848ccc0d6db623ca8b1a3db',
  ],
  [
    'setup/prompts.js',
    1023,
    'a0b1479c53ff444c73d72b3bfb001faa3834544869958729b0b524837f7ce056',
  ],
  [
    'setup/register.d.ts',
    1273,
    'da5b9233e8740cfd748979a7446d35af8ced13c3413ca4c8ebd81d262405faa0',
  ],
  [
    'setup/register.js',
    14764,
    'a009ac96b272eefa634b5fe06fcd84b4cb111b9ea5a88f00309e379f41dfe603',
  ],
  [
    'setup/setup-lock.js',
    3016,
    'f696d4bc38e3fa1d9e0c18afc93ad10bc1bb33d9b579849e86cadb71f69bb153',
  ],
  [
    'setup/types.d.ts',
    6889,
    '3de3fb0fed597c1a709c95f1c39c6deca651499fde270c0867b69d17df8523f7',
  ],
  [
    'store/attribution.d.ts',
    2200,
    '8eb2f32a8e2e29a75abb69e1d3af9157fcdcc59b375f8707c3ac7234f46a8be0',
  ],
  [
    'store/attribution.js',
    3401,
    'a60eef9dcefac54ee76eb94225803a10a469d55198005d38294eb585b4dc1b87',
  ],
  [
    'store/errors.d.ts',
    3237,
    'df15228ca508b2ee44b694e86533dc14d23a9fd19cdec1a210fcc3e277fe94d4',
  ],
  [
    'store/errors.js',
    1432,
    '50be3531e432e91de73d67f15a66fed439d124802ae72d19f6c5d4c75cd670dc',
  ],
  [
    'store/hooks.d.ts',
    1067,
    '8ebc33dfd6ff7069edc7a06e339edc85101e05d54bbe825257fe2a05c801d1eb',
  ],
  [
    'store/hooks.js',
    1947,
    'f5a5b5cddbe648c0d09e586cd73a236ab829aece9ce283e42c6f648164f17155',
  ],
  [
    'store/identity.d.ts',
    1951,
    '8cb1d95cd8fa6bf92d923ba638213f74ad494451622b4870b1dae934512b203f',
  ],
  [
    'store/identity.js',
    2923,
    '5f675917bbca5485a2f502ba14a8d31ab7d3d1e7077300ffb547a80e9a999a47',
  ],
  [
    'store/index.d.ts',
    2221,
    '5018d3b5a1387b881f286475cba959a18059685f06fc7026e69706d4b182e932',
  ],
  [
    'store/index.js',
    554,
    '26ed0d3c05e44cb0d98564f7759f46831c170f7ce7f331f3c8f83a13977d9d55',
  ],
  [
    'store/limits-namespace.d.ts',
    917,
    '99005e28683656945c57675f09d421123123cb3525eb25e57569e4c275147697',
  ],
  [
    'store/limits-namespace.js',
    2070,
    '0e2ebe543040aafe38ec06227e4b7db562805810fe7c6bc0b0e59efd4ecf4e28',
  ],
  [
    'store/mutate.d.ts',
    9410,
    'cd17c060b5b95c966ed5240a310203a6b48c84145345e0121b810ff84265223b',
  ],
  [
    'store/mutate.js',
    21453,
    '8d45645c978da6c928f7317b4587cfaa0814eb2e4d867e338263943b6953daa7',
  ],
  [
    'store/pool.d.ts',
    14312,
    '179fcc690453eb2ab29a37df34a3043ad0be67ee9576270fa17e20c1ec53372f',
  ],
  [
    'store/pool.js',
    6806,
    '261eddb600fa4c71843ecd29e46dee8f794d0dc17666f006361e8615fb3aae5f',
  ],
  [
    'store/provider-state.d.ts',
    7226,
    '5a34f11c74d1bbf6fcb384845085c0aacd9df28b8102141577690e9406475240',
  ],
  [
    'store/provider-state.js',
    11627,
    '9a4457d1b74ed61fb5442cff6f327175f65daca9dd9fd5c3a578c0e000191d2a',
  ],
  [
    'store/publication.d.ts',
    1454,
    '2166d6a8d11dbc7c2a4e3edbae5a8ef86b01672f28e27a687ffe322ba4025eae',
  ],
  [
    'store/publication.js',
    15814,
    'fbb1376afb0f770529a8ea0a64c6db68272d3937cf13ee8a5063181667fd0a35',
  ],
  [
    'store/pull.d.ts',
    1737,
    '5036291d3e4a9096e616d00afe180b52770c1555adcf1fdfbd48555fca26e762',
  ],
  [
    'store/pull.js',
    6471,
    'a9998e4822b8836038dab97d15e3606848c5b0b6a59a20f5131a45e8af5b9a26',
  ],
  [
    'store/quota-writer.js',
    13496,
    'f02a55e0c5f15406c52025733add281de3e13bad4121fa2d7a04748624d31452',
  ],
  [
    'store/refresh-lock.d.ts',
    2419,
    '50401b2e9b69b73592e0a4391fc1992a380539360b7cabfe5fce6d35fb29c648',
  ],
  [
    'store/refresh-lock.js',
    4655,
    'f2a316af681d1a14254873b9dc2d608a76919b7ba930636ee9f266c99195fb67',
  ],
  [
    'store/refresh.d.ts',
    2996,
    'c0ac1dcfd2393ac0683f4f4503a0b732ff35d621768a9fe6c3c69e05e43aa35c',
  ],
  [
    'store/refresh.js',
    10760,
    '9159a762f3b582f4d67cb54a53f640d881b153c570ffb4630314e8ab31462853',
  ],
  [
    'store/reserved.js',
    536,
    '0d7f5f728cda7347c8dc6511f22ecd0bf5eb3553ce4426f97531c9ce2e636aae',
  ],
  [
    'store/rows.d.ts',
    16754,
    '94b2939cf47df73d159d0ca0fd7c1f2b8fde621d77fa66403970e53776b3e549',
  ],
  [
    'store/rows.js',
    68946,
    'dd429de2a29bdaa8b1a1f6c65b2ab0e5b51008ffb05db3e0d673a3312e0f9c5a',
  ],
  [
    'store/runtime.d.ts',
    2372,
    'f833a967722408f506972035fcb4f2220c571094d729f7998cf9383aeeaecfc6',
  ],
  [
    'store/runtime.js',
    3233,
    '5704141d7a6e3244cbe5d54df6195fa62e5b3bc993cce5b5971b343fdba189a1',
  ],
  [
    'store/schema.d.ts',
    23061,
    'eac9f272fe38e6ee7b052e74d7d6ff397052c6ee0d23b0271511e51e14381c26',
  ],
  [
    'store/schema.js',
    31382,
    '48a703741ccd8e5e2cc549d918e3ff8d85827fff6a10237d5b8202751920a949',
  ],
  [
    'store/settings.d.ts',
    3858,
    '77f0a409d8f385d4e3d1707c808fee1a8f419ca6330c3fdfb747cf31fb396dbf',
  ],
  [
    'store/settings.js',
    7369,
    '8792a9ae72c8386ac94750a3284fad3db02160ce39dae312ef7a5a020f22aa6d',
  ],
  [
    'store/torn.d.ts',
    3820,
    'ae98e668d79c5154978ebe38675aeedb9afffa2a0d40f068813fc84993535822',
  ],
  [
    'store/torn.js',
    15777,
    'ed9c968216a82a5367731b4dbe7a98243d99e38b1db19dcd7cb119471c8547d2',
  ],
  [
    'tui-prefs/watcher.js',
    9206,
    'c7287f4fd235acf1dc56c988262412afb5ba89e0c54efe5d90958bd97f6d5c41',
  ],
  [
    'tui/index.d.ts',
    281,
    '9d4555b13b599cdef275f1501154d3802ac237a17ee06fafd34e05a183918921',
  ],
  [
    'tui/index.js',
    950,
    'c9a1e381382128b64eea0b3b049beb1b210cb68e768ea04683662b8b1a73bbb1',
  ],
  [
    'util/account-identity.d.ts',
    301,
    '99a545b419d80dedfd9df0725c2a4c476080ae7f76fc90034df253813c4c77e3',
  ],
  [
    'util/account-identity.js',
    326,
    'd3f0eed6394bc1da000f82308057079689cd59beb28cc07eccbcb04d7446fdae',
  ],
  [
    'util/any-signal.js',
    1508,
    '454adc21f90c42f5caa2c6b8374c1a7532623a1b954fe06a030afbc9248c10fe',
  ],
  [
    'util/vault-host.d.ts',
    135,
    'd7900572b7d6ba2764f90d53d9b0b226ace27414c2a44477f40ee31fb30109fc',
  ],
  [
    'util/vault-host.js',
    271,
    'b9d7abf9e59850c09eca839fd6aeee26f5fd181433af63650f78bb27c160e7ab',
  ],
]

type CanonicalEntry = {
  output: string
  bytes: number
  hash: string
} & (
  | { kind: 'dist'; source: `package/dist/${string}` }
  | { kind: 'source'; source: `package/src/${string}` }
)

// Compile the public TSX with the host renderer, reusing the adjacent quota modules.
// Authored source and its declaration belong to OpenCode, never the core profile.
const sidebarCanonical: readonly CanonicalEntry[] = [
  {
    kind: 'dist',
    source: 'package/dist/quota-sidebar/index.d.ts',
    output: 'quota-sidebar/index.d.ts',
    bytes: 1672,
    hash: '238637fa4ae89e0ce90d78a1151850020d8949c7fabba93788abccfa6d9c6010',
  },
  {
    kind: 'source',
    source: 'package/src/quota-sidebar/index.tsx',
    output: 'quota-sidebar/index.tsx',
    bytes: 3242,
    hash: '9d30caefa4d29cd24f12ad90a62c0a793f8c9bfaaad67f524ec1cbbf5f684e79',
  },
]

const routingAccessorCanonical: readonly CanonicalEntry[] = [
  {
    kind: 'dist',
    source: 'package/dist/routing-accessor/cache-policy.d.ts',
    output: 'routing-accessor/cache-policy.d.ts',
    bytes: 3353,
    hash: 'a436bc3daf2e937c3868afbf8b3620e6589923e583387d53eda9a52a3349a98d',
  },
  {
    kind: 'dist',
    source: 'package/dist/routing-accessor/cache-policy.js',
    output: 'routing-accessor/cache-policy.js',
    bytes: 7058,
    hash: '1a6eb0ccd5d7786dfaf356e6b3955931ecbc75fd8d15d01d0e457bcee7a8a569',
  },
  {
    kind: 'dist',
    source: 'package/dist/routing-accessor/handle.js',
    output: 'routing-accessor/handle.js',
    bytes: 401,
    hash: '48b43d32a5630711ca5d810cdb54a3b8c92d6a95a47155c4160933a2265924fd',
  },
  {
    kind: 'dist',
    source: 'package/dist/routing-accessor/index.d.ts',
    output: 'routing-accessor/index.d.ts',
    bytes: 15792,
    hash: '7e11076c539e517461b616b7bbbff6a700dd98512728529fe5d0fcfe815486f9',
  },
  {
    kind: 'dist',
    source: 'package/dist/routing-accessor/index.js',
    output: 'routing-accessor/index.js',
    bytes: 34301,
    hash: '091e58fffb833a22dfc9b6bdaa66170b51eb54269e305c298aaff9813d8784fe',
  },
]

function canonicalEntries(
  consumer: CommonAuthEmbeddingPackage,
): CanonicalEntry[] {
  return [
    ...canonical
      .filter(
        ([path]) =>
          consumer === 'opencode' ||
          // Only the OpenCode installer interfaces reach the limits declarations.
          !/^(?:rpc|tui|opencode2|setup|limits)\//.test(path),
      )
      .map(
        ([output, bytes, hash]): CanonicalEntry => ({
          kind: 'dist',
          source: `package/dist/${output}`,
          output,
          bytes,
          hash,
        }),
      ),
    ...(consumer === 'opencode'
      ? [...sidebarCanonical, ...routingAccessorCanonical]
      : []),
  ]
}

export const sha256 = (bytes: Uint8Array | string) =>
  createHash('sha256').update(bytes).digest('hex')

function field(header: Buffer, start: number, end: number): string {
  const bytes = header.subarray(start, end)
  const zero = bytes.indexOf(0)
  return bytes.subarray(0, zero < 0 ? bytes.length : zero).toString('utf8')
}

function octal(value: string): number {
  if (!/^[0-7]+$/.test(value.trim()))
    throw new Error('archive: invalid numeric field')
  const number = Number.parseInt(value.trim(), 8)
  if (!Number.isSafeInteger(number))
    throw new Error('archive: numeric overflow')
  return number
}

/** Decode headers into memory without filesystem traversal.
 * Tests supply fixture hashes; the production function uses fixed publication hashes.
 */
export function readVerifiedArchive(
  compressed: Buffer,
  pin: Readonly<{ sha256: string; sri: string }>,
): Map<string, Buffer> {
  if (sha256(compressed) !== pin.sha256)
    throw new Error('integrity: SHA256 mismatch')
  const sri = `sha512-${createHash('sha512').update(compressed).digest('base64')}`
  if (sri !== pin.sri) throw new Error('integrity: SHA512 SRI mismatch')
  const tar = gunzipSync(compressed, { maxOutputLength: 16 * 1024 * 1024 })
  const entries = new Map<string, Buffer>()
  let offset = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) {
      if (
        tar.length - offset < 1024 ||
        !tar.subarray(offset).every((byte) => byte === 0)
      )
        throw new Error('archive: invalid end marker')
      return entries
    }
    const checksum = header.reduce(
      (sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte),
      0,
    )
    if (octal(field(header, 148, 156)) !== checksum)
      throw new Error('archive: checksum mismatch')
    if (field(header, 257, 263) !== 'ustar')
      throw new Error('archive: unsupported header')
    const prefix = field(header, 345, 500)
    const name = `${prefix ? `${prefix}/` : ''}${field(header, 0, 100)}`
    if (
      !name.startsWith('package/') ||
      name.includes('\\') ||
      !/^[a-zA-Z0-9_./-]+$/.test(name) ||
      name.split('/').some((part) => !part || part === '.' || part === '..')
    )
      throw new Error('archive: unsafe path')
    if (entries.has(name)) throw new Error('archive: duplicate path')
    const kind = header[156]
    if (kind === 50) throw new Error('archive: symlink')
    if (kind === 49) throw new Error('archive: hardlink')
    if (kind !== 48 && kind !== 0) throw new Error('archive: nonregular entry')
    if (field(header, 157, 257))
      throw new Error('archive: unexpected link target')
    const size = octal(field(header, 124, 136))
    const end = offset + 512 + size
    if (end > tar.length) throw new Error('archive: truncated payload')
    entries.set(name, tar.subarray(offset + 512, end))
    offset += 512 + Math.ceil(size / 512) * 512
  }
  throw new Error('archive: missing end marker')
}

export function validatePublication(
  entries: ReadonlyMap<string, Buffer>,
): void {
  const pkg = JSON.parse(
    entries.get('package/package.json')?.toString() ?? 'null',
  )
  if (pkg?.name !== '@cortexkit/common-auth')
    throw new Error('publication: identity')
  if (pkg.version !== producerVersion) throw new Error('publication: version')
  for (const [root, targets] of Object.entries(
    embeddingProfiles.opencode.publicRoots,
  )) {
    if (JSON.stringify(pkg.exports?.[root]) !== JSON.stringify(targets))
      throw new Error(`publication: exports ${root}`)
  }
  if (
    pkg.license !== 'MIT' ||
    sha256(entries.get('package/LICENSE') ?? '') !==
      'bf737fd6a5d9da55873eb7ea481fd9e875bcfefc13ed42766a1964c6040c5581'
  )
    throw new Error('publication: license')
  if (
    entries.size !== 387 ||
    sha256(`${[...entries.keys()].sort().join('\n')}\n`) !==
      '883f7df1c2f9a0d10e23fc4f41fe871a5e2e8b8fd4c1f65ec0547a736b24d983'
  )
    throw new Error('publication: inventory')
  for (const { source, output, bytes, hash } of canonicalEntries('opencode')) {
    const data = entries.get(source)
    if (!data || data.length !== bytes || sha256(data) !== hash)
      throw new Error(`publication: bytes ${output}`)
  }
  if (
    sha256(entries.get('package/package.json') ?? '') !==
    'fc3e53b252b9194a968ba85b5350432c51ce9e34ff17d5865c0b73b2918e3634'
  )
    throw new Error('publication: manifest bytes')
}

async function inventory(directory: string, prefix = ''): Promise<string[]> {
  const result: string[] = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = `${prefix}${entry.name}`
    if (entry.isDirectory())
      result.push(...(await inventory(join(directory, entry.name), `${path}/`)))
    else if (entry.isFile()) result.push(path)
    else throw new Error(`output: nonregular entry ${path}`)
  }
  return result.sort()
}

async function refuseSymlinks(root: string, path: string): Promise<void> {
  let current = root
  for (const part of path.split('/')) {
    current = join(current, part)
    const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (stat?.isSymbolicLink()) throw new Error(`output: symlink ${current}`)
  }
}

export async function embedCommonAuth(
  root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..'),
  check = false,
): Promise<void> {
  await embedCommonAuthPackages(['opencode'], root, check)
}

function profileOutputs(
  entries: ReadonlyMap<string, Buffer>,
  consumer: CommonAuthEmbeddingPackage,
  generatorSha256: string,
): Map<string, Buffer> {
  const profile = embeddingProfiles[consumer]
  // Core includes the settings watcher, but not the RPC or TUI renderer APIs.
  const selected = canonicalEntries(consumer)
  const files = selected.map(({ source, output, bytes, hash }) => ({
    source,
    output,
    bytes,
    sourceSha256: hash,
    outputSha256: hash,
    transform: 'verbatim',
  }))
  const manifest = {
    schema: 1,
    package: '@cortexkit/common-auth',
    version: producerVersion,
    artifactStatus,
    archiveBytes: productionPin.archiveBytes,
    publicRoots: profile.publicRoots,
    input: inputPath,
    tarballSha256: productionPin.sha256,
    sri: productionPin.sri,
    shasum: productionPin.shasum,
    canonicalFiles: files.length,
    canonicalBytes: files.reduce((total, file) => total + file.bytes, 0),
    generator: {
      path: 'packages/opencode/scripts/embed-common-auth.ts',
      version: 4,
      sha256: generatorSha256,
    },
    files,
    transforms: [],
    notice: {
      source: 'package/LICENSE',
      output: 'NOTICE.txt',
      sha256: sha256(entries.get('package/LICENSE')!),
    },
  }
  const outputs = new Map<string, Buffer>(
    files.map((file) => [file.output, entries.get(file.source)!]),
  )
  outputs.set(
    'source-output.json',
    Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`),
  )
  outputs.set('NOTICE.txt', entries.get('package/LICENSE')!)
  return outputs
}

/** Internal build coordination only; each package owns its fixed generated destination. */
export async function embedCommonAuthPackages(
  packages: readonly CommonAuthEmbeddingPackage[],
  root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..'),
  check = false,
): Promise<void> {
  if (
    !packages.length ||
    new Set(packages).size !== packages.length ||
    packages.some((name) => !Object.hasOwn(embeddingProfiles, name))
  )
    throw new Error('output: expected unique known consumer packages')
  // Verify the fixed archive before inspecting outputs, so an input read or integrity failure stops processing before existing outputs are used.
  const entries = readVerifiedArchive(
    await readFile(join(root, inputPath)),
    productionPin,
  )
  validatePublication(entries)
  const generatorSha256 = sha256(await readFile(fileURLToPath(import.meta.url)))
  const targets = packages.map((name) => ({
    path: embeddingProfiles[name].outputPath,
    outputs: profileOutputs(entries, name, generatorSha256),
  }))
  // Admit every destination before any replacement. A refused second target cannot damage the first.
  for (const target of targets) await refuseSymlinks(root, target.path)
  const claimed: string[] = []
  try {
    for (const { path: targetPath, outputs } of targets) {
      const destination = join(root, targetPath)
      if (check) {
        if (
          JSON.stringify(await inventory(destination)) !==
          JSON.stringify([...outputs.keys()].sort())
        )
          throw new Error('output: inventory mismatch')
        for (const [path, bytes] of outputs) {
          if (!(await readFile(join(destination, path))).equals(bytes))
            throw new Error(`output: bytes ${path}`)
        }
      } else {
        claimed.push(destination)
        await rm(destination, { force: true, recursive: true })
        for (const [path, bytes] of outputs) {
          await mkdir(dirname(join(destination, path)), { recursive: true })
          await writeFile(join(destination, path), bytes)
        }
      }
    }
  } catch (error) {
    // Only destinations admitted and claimed by this invocation can be partial outputs.
    await Promise.all(
      claimed.map((path) => rm(path, { force: true, recursive: true })),
    )
    throw error
  }
}

if (import.meta.main) {
  if (process.argv.slice(2).some((arg) => arg !== '--check'))
    throw new Error('Usage: bun embed-common-auth.ts [--check]')
  await embedCommonAuth(undefined, process.argv.includes('--check'))
  console.log(
    `common-auth ${producerVersion} (${artifactStatus}): verified ${canonicalEntries('opencode').length} canonical files (${canonicalEntries('opencode').reduce((total, { bytes }) => total + bytes, 0)} bytes) and MIT notice`,
  )
}

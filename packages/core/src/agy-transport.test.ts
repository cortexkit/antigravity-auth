import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { readFileSync } from 'node:fs'
import * as net from 'node:net'
import * as tls from 'node:tls'
import identityProjection from '../../../test-fixtures/agy-cli-1.5.23/identity-projection.json'

import {
  type AgyResponseFraming,
  buildAgyCliHeaderPairs,
  buildResponseStream,
  ContentLengthStream,
  DEFAULT_AGY_IDLE_TIMEOUT_MS,
  DEFAULT_AGY_RESPONSE_HEADER_TIMEOUT_MS,
  fetchWithAgyCliTransport,
} from './agy-transport.ts'

type AgyWireFixture = {
  capture: {
    version: string
    endpoint: string
    httpVersion: string
  }
  headers: Array<[string, string]>
  envelopeKeys: string[]
  requestKeys: string[]
}

const AGY_1_1_24_WIRE_FIXTURE = JSON.parse(
  readFileSync(
    new URL(
      '../../../test-fixtures/agy-cli-1.1.24-stream-request.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as AgyWireFixture

const savedProxyEnv = {
  HTTPS_PROXY: process.env.HTTPS_PROXY,
  https_proxy: process.env.https_proxy,
  ALL_PROXY: process.env.ALL_PROXY,
  all_proxy: process.env.all_proxy,
  NO_PROXY: process.env.NO_PROXY,
  no_proxy: process.env.no_proxy,
}

function restoreProxyEnv(): void {
  for (const [key, value] of Object.entries(savedProxyEnv)) {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
}

function disableProxyEnv(): void {
  delete process.env.HTTPS_PROXY
  delete process.env.https_proxy
  delete process.env.ALL_PROXY
  delete process.env.all_proxy
  process.env.NO_PROXY = '*'
  process.env.no_proxy = '*'
}

function setProxyEnv(port: number): void {
  process.env.HTTPS_PROXY = `http://127.0.0.1:${port}`
  delete process.env.https_proxy
  delete process.env.ALL_PROXY
  delete process.env.all_proxy
  delete process.env.NO_PROXY
  delete process.env.no_proxy
}

type SocketProbe = {
  server: net.Server
  accepted: Promise<net.Socket>
  peerClosed: Promise<void>
  getPeer(): net.Socket | undefined
}

function createSocketProbe(
  onData: (socket: net.Socket, chunk: Buffer) => void = () => {},
): SocketProbe {
  let peer: net.Socket | undefined
  let acceptPeer: (socket: net.Socket) => void
  let markPeerClosed: () => void
  const accepted = new Promise<net.Socket>((resolve) => {
    acceptPeer = resolve
  })
  const peerClosed = new Promise<void>((resolve) => {
    markPeerClosed = resolve
  })
  const server = net.createServer((socket) => {
    peer = socket
    socket.on('data', (chunk) => onData(socket, chunk))
    socket.once('close', () => markPeerClosed())
    acceptPeer(socket)
  })
  return { server, accepted, peerClosed, getPeer: () => peer }
}

async function listen(server: net.Server, host: string): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, host, resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  return address.port
}

async function closeServer(server: net.Server): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
}

async function closeSocketProbe(probe: SocketProbe): Promise<void> {
  probe.getPeer()?.destroy()
  await closeServer(probe.server)
}

async function collect(
  stream: ContentLengthStream,
  inputs: Buffer[],
): Promise<Buffer> {
  const chunks: Buffer[] = []
  stream.on('data', (c: Buffer) => chunks.push(c))
  const done = new Promise<void>((resolve) => stream.on('end', resolve))
  for (const input of inputs) stream.write(input)
  stream.end()
  await done
  return Buffer.concat(chunks)
}

// Resolves to what a promise settled with, or reports it still pending; a
// body that never settles is the failure these transport tests look for.
async function settledWithin(
  pending: Promise<unknown>,
  ms = 500,
): Promise<{ value: unknown } | { error: string } | 'pending'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      pending.then(
        (value) => ({ value }),
        (error: unknown) => ({
          error: error instanceof Error ? error.name : String(error),
        }),
      ),
      new Promise<'pending'>((resolve) => {
        timer = setTimeout(() => resolve('pending'), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// A loopback peer that writes `wire` as the response body, then either ends
// the connection or keeps it open like a keep-alive server.
async function withBodyPeer(
  wire: string,
  end: boolean,
  check: (peer: {
    client: net.Socket
    peerClosed: Promise<void>
  }) => Promise<void>,
): Promise<void> {
  let markClosed!: () => void
  const peerClosed = new Promise<void>((resolve) => {
    markClosed = resolve
  })
  let peer: net.Socket | undefined
  const server = net.createServer((socket) => {
    peer = socket
    socket.on('error', () => {})
    socket.once('close', () => markClosed())
    if (end) socket.end(wire)
    else if (wire) socket.write(wire)
  })
  const port = await listen(server, '127.0.0.1')
  const client = net.connect({ host: '127.0.0.1', port })
  client.on('error', () => {})
  await new Promise<void>((resolve) => client.once('connect', resolve))
  try {
    await check({ client, peerClosed })
  } finally {
    client.destroy()
    peer?.destroy()
    await closeServer(server)
  }
}

describe('agy transport', () => {
  afterEach(() => {
    restoreProxyEnv()
  })

  it('has bounded default header and idle timeouts', () => {
    expect(DEFAULT_AGY_RESPONSE_HEADER_TIMEOUT_MS).toBe(180_000)
    expect(DEFAULT_AGY_IDLE_TIMEOUT_MS).toBe(180_000)
  })

  it('preserves the agy 1.5.23 generation header order', () => {
    expect(
      buildAgyCliHeaderPairs(
        'https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent',
        {
          headers: { Authorization: 'Bearer token' },
          body: '{}',
        },
      ).map(([name]) => name),
    ).toEqual(identityProjection.header_order)
  })

  it('retains the captured agy CLI 1.1.24 stream headers except for body framing', () => {
    const body = JSON.stringify({ request: { contents: [] } })
    const pairs = buildAgyCliHeaderPairs(
      AGY_1_1_24_WIRE_FIXTURE.capture.endpoint,
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token',
          'Content-Type': 'application/json',
          'User-Agent':
            'antigravity/cli/1.1.24 (aidev_client; os_type=darwin; arch=arm64; cl=974782877; auth_method=consumer)',
          'Accept-Encoding': 'gzip',
          'x-opencode-session-id': 'synthetic-child',
          'x-opencode-parent-session-id': 'synthetic-parent',
        },
        body,
      },
    ).map(([name, value]) => [
      name,
      name === 'Authorization' ? '<redacted>' : value,
    ])

    expect(AGY_1_1_24_WIRE_FIXTURE.capture).toMatchObject({
      version: '1.1.24',
      httpVersion: 'HTTP/1.1',
    })
    expect(pairs).toEqual(
      AGY_1_1_24_WIRE_FIXTURE.headers.map(([key, value]) =>
        key === 'Transfer-Encoding'
          ? ['Content-Length', String(Buffer.byteLength(body))]
          : [key, value],
      ),
    )
  })

  it('rejects immediately when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      fetchWithAgyCliTransport(
        'https://example.com/x',
        { method: 'POST' },
        { signal: controller.signal },
      ),
    ).rejects.toThrow(/aborted/i)
  })

  it('destroys a direct TLS connection when aborted', async () => {
    const connect = spyOn(tls, 'connect')
    disableProxyEnv()
    const probe = createSocketProbe()
    const port = await listen(probe.server, 'localhost')
    const controller = new AbortController()
    const request = fetchWithAgyCliTransport(
      `https://localhost:${port}/v1internal:streamGenerateContent`,
      { method: 'POST' },
      { signal: controller.signal, timeoutMs: 2_000 },
    )

    try {
      await probe.accepted
      controller.abort()
      await expect(request).rejects.toThrow(/aborted/i)
      await probe.peerClosed
      // agy only offers HTTP/1.1, even when the peer supports HTTP/2.
      expect(connect.mock.calls[0]?.[0]).toMatchObject({
        ALPNProtocols: identityProjection.client_alpn_offered,
      })
    } finally {
      connect.mockRestore()
      await closeSocketProbe(probe)
    }
  })

  it('destroys a proxy connection when aborted before CONNECT responds', async () => {
    const probe = createSocketProbe()
    const port = await listen(probe.server, '127.0.0.1')
    setProxyEnv(port)
    const controller = new AbortController()
    const request = fetchWithAgyCliTransport(
      'https://example.com/v1internal:streamGenerateContent',
      { method: 'POST' },
      { signal: controller.signal, timeoutMs: 2_000 },
    )

    try {
      await probe.accepted
      controller.abort()
      await expect(request).rejects.toThrow(/aborted/i)
      await probe.peerClosed
    } finally {
      await closeSocketProbe(probe)
    }
  })

  it('destroys a tunneled TLS connection when aborted during handshake', async () => {
    const connect = spyOn(tls, 'connect')
    let connected = false
    let markTunnelStarted: () => void
    const tunnelStarted = new Promise<void>((resolve) => {
      markTunnelStarted = resolve
    })
    const probe = createSocketProbe((socket) => {
      if (!connected) {
        connected = true
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        return
      }
      markTunnelStarted()
    })
    const port = await listen(probe.server, '127.0.0.1')
    setProxyEnv(port)
    const controller = new AbortController()
    const request = fetchWithAgyCliTransport(
      'https://example.com/v1internal:streamGenerateContent',
      { method: 'POST' },
      { signal: controller.signal, timeoutMs: 2_000 },
    )

    try {
      await tunnelStarted
      controller.abort()
      await expect(request).rejects.toThrow(/aborted/i)
      await probe.peerClosed
      // The proxy tunnel must offer the same ALPN identity as a direct send.
      expect(connect.mock.calls[0]?.[0]).toMatchObject({
        ALPNProtocols: identityProjection.client_alpn_offered,
      })
    } finally {
      connect.mockRestore()
      await closeSocketProbe(probe)
    }
  })

  it('times out while waiting for response headers', async () => {
    const server = net.createServer((socket) => {
      socket.on('data', () => {
        // Accept the connection but never respond.
      })
    })
    const port = await listen(server, '127.0.0.1')
    setProxyEnv(port)

    const debugLines: string[] = []
    try {
      await expect(
        fetchWithAgyCliTransport(
          'https://example.com/v1internal:streamGenerateContent',
          {
            method: 'POST',
            headers: {
              'User-Agent':
                'antigravity/cli/1.1.24 (aidev_client; os_type=darwin; arch=arm64; cl=974782877; auth_method=consumer)',
            },
            body: JSON.stringify({ x: 1 }),
          },
          {
            timeoutMs: 20,
            onDebug: (line) => debugLines.push(line),
          },
        ),
      ).rejects.toThrow(
        'Antigravity request timed out waiting for response headers after 20ms',
      )

      expect(
        debugLines.some((l) =>
          l.includes('proxy CONNECT response timeout after 20ms'),
        ),
      ).toBe(true)
    } finally {
      await closeServer(server)
    }
  })

  it('rejects when the peer closes before response headers', async () => {
    const probe = createSocketProbe((socket) => {
      socket.end()
    })
    const port = await listen(probe.server, '127.0.0.1')
    setProxyEnv(port)
    const request = fetchWithAgyCliTransport(
      'https://example.com/v1internal:streamGenerateContent',
      { method: 'POST', body: '{}' },
      { timeoutMs: 750 },
    ).catch((error: unknown) => error)

    try {
      const error = await request
      await probe.peerClosed
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain(
        'Socket closed before response headers',
      )
    } finally {
      await closeSocketProbe(probe)
      await request
    }
  })

  describe('ContentLengthStream', () => {
    it('emits exactly contentLength bytes and ends', async () => {
      const out = await collect(new ContentLengthStream(5), [
        Buffer.from('hello'),
      ])
      expect(out.toString()).toBe('hello')
    })

    it('discards trailing bytes belonging to the next keep-alive response', async () => {
      const out = await collect(new ContentLengthStream(5), [
        Buffer.from('helloEXTRA_NEXT_RESPONSE'),
      ])
      expect(out.toString()).toBe('hello')
    })

    it('reassembles a body split across chunks', async () => {
      const out = await collect(new ContentLengthStream(6), [
        Buffer.from('foo'),
        Buffer.from('bar'),
        Buffer.from('baz'),
      ])
      expect(out.toString()).toBe('foobar')
    })
  })

  describe('ContentLengthStream framing', () => {
    it('rejects a body that ends before its declared length', async () => {
      const stream = new ContentLengthStream(9)
      const failed = new Promise<Error>((resolve) =>
        stream.on('error', resolve),
      )
      stream.on('data', () => {})
      stream.write(Buffer.from('abc'))
      stream.end()
      expect((await failed).message).toBe(
        'Antigravity response ended before its declared length',
      )
    })

    it('ends an empty body without waiting for more input', async () => {
      const stream = new ContentLengthStream(0)
      const ended = new Promise<void>((resolve) => stream.on('end', resolve))
      stream.resume()
      expect(await settledWithin(ended)).toEqual({ value: undefined })
    })
  })

  describe('response body lifetime', () => {
    const chunked: AgyResponseFraming = { chunked: true, gzip: false }
    const length = (contentLength: number): AgyResponseFraming => ({
      chunked: false,
      gzip: false,
      contentLength,
    })

    it('caller abort rejects a pending read and closes the peer', async () => {
      await withBodyPeer('', false, async ({ client, peerClosed }) => {
        const caller = new AbortController()
        const body = buildResponseStream(
          client,
          Buffer.alloc(0),
          chunked,
          caller.signal,
          30_000,
        )
        const read = settledWithin(new Response(body).text())
        caller.abort()
        expect(await settledWithin(peerClosed)).toEqual({ value: undefined })
        expect(await read).toEqual({ error: 'AbortError' })
      })
    })

    it('the idle watchdog rejects a pending read and closes the peer', async () => {
      await withBodyPeer('', false, async ({ client, peerClosed }) => {
        const body = buildResponseStream(
          client,
          Buffer.alloc(0),
          chunked,
          undefined,
          40,
        )
        const read = settledWithin(new Response(body).text())
        expect(await settledWithin(peerClosed)).toEqual({ value: undefined })
        expect(await read).toEqual({ error: 'Error' })
      })
    })

    for (const [label, wire, framing] of [
      ['a short fixed-length body', 'abc', length(9)],
      ['a chunked body without its last chunk', '3\r\nabc\r\n', chunked],
      ['a chunked body cut inside a chunk', '9\r\nabc', chunked],
    ] as const) {
      it(`rejects ${label} at EOF`, async () => {
        await withBodyPeer(wire, true, async ({ client }) => {
          const body = buildResponseStream(client, Buffer.alloc(0), framing)
          expect(await settledWithin(new Response(body).text())).toEqual({
            error: 'Error',
          })
        })
      })
    }

    for (const [label, wire, framing] of [
      ['fixed length', 'abc', length(3)],
      ['chunked', '3\r\nabc\r\n0\r\n\r\n', chunked],
      [
        'chunked with a trailer',
        '3\r\nabc\r\n0\r\nX-Trailer: y\r\n\r\n',
        chunked,
      ],
    ] as const) {
      it(`completes a ${label} body on a keep-alive peer and closes it`, async () => {
        await withBodyPeer(wire, false, async ({ client, peerClosed }) => {
          const body = buildResponseStream(
            client,
            Buffer.alloc(0),
            framing,
            undefined,
            30_000,
          )
          expect(await settledWithin(new Response(body).text())).toEqual({
            value: 'abc',
          })
          expect(await settledWithin(peerClosed)).toEqual({ value: undefined })
        })
      })
    }

    it('ends a zero content-length body without waiting for bytes', async () => {
      await withBodyPeer('', false, async ({ client }) => {
        const body = buildResponseStream(
          client,
          Buffer.alloc(0),
          length(0),
          undefined,
          30_000,
        )
        expect(await settledWithin(new Response(body).text())).toEqual({
          value: '',
        })
      })
    })

    it('a cancelled Web body closes the peer', async () => {
      await withBodyPeer('', false, async ({ client, peerClosed }) => {
        const body = buildResponseStream(
          client,
          Buffer.alloc(0),
          chunked,
          undefined,
          30_000,
        )
        expect(await settledWithin(body.cancel())).toEqual({ value: undefined })
        expect(await settledWithin(peerClosed)).toEqual({ value: undefined })
      })
    })

    it('a decoder error before gunzip rejects the read instead of escaping', async () => {
      await withBodyPeer(
        'zz\r\nabc\r\n',
        false,
        async ({ client, peerClosed }) => {
          const body = buildResponseStream(client, Buffer.alloc(0), {
            chunked: true,
            gzip: true,
          })
          expect(await settledWithin(new Response(body).text())).toEqual({
            error: 'Error',
          })
          expect(await settledWithin(peerClosed)).toEqual({ value: undefined })
        },
      )
    })
  })
})

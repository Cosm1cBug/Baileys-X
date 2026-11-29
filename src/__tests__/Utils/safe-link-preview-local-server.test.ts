import { jest } from '@jest/globals'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const realHttp = require('http') as typeof import('http')
const realDns = require('dns') as typeof import('dns')
let localPort = 0
let dnsLookups = 0

// The policy exception and routing rewrite exist only in this test. They allow
// the production transport to exercise a real server without external access.
jest.unstable_mockModule('../../Utils/preview-address', () => ({ isPublicPreviewAddress: () => true }))
jest.unstable_mockModule('dns', () => ({
	...realDns,
	lookup: (_host: string, _options: unknown, callback: (error: Error | null, addresses: unknown) => void) => {
		dnsLookups += 1
		process.nextTick(() => callback(null, [{ address: '127.0.0.1', family: 4 }]))
	}
}))
jest.unstable_mockModule('http', () => ({
	...realHttp,
	request: (url: URL, options: Parameters<typeof realHttp.request>[1]) => {
		const local = new URL(url)
		local.port = String(localPort)
		return realHttp.request(local, options)
	}
}))
const { safeLinkPreviewFetch } = await import('../../Utils/safe-link-preview-fetch')

let server: Server
let handler: (req: IncomingMessage, res: ServerResponse) => void
beforeAll(async () => {
	server = createServer((req, res) => handler(req, res))
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	const address = server.address()
	if (!address || typeof address === 'string') throw new Error('Missing local test port')
	localPort = address.port
})
afterAll(async () => {
	await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())))
})
beforeEach(() => {
	dnsLookups = 0
})

it('fetches a real local response and revalidates DNS for a redirect', async () => {
	const seenHeaders: IncomingMessage['headers'][] = []
	handler = (req, res) => {
		seenHeaders.push(req.headers)
		if (req.url === '/start') {
			res.writeHead(302, { location: '/next' })
			res.end()
		} else {
			res.writeHead(200, { 'content-type': 'text/html' })
			res.end('<title>local fixture</title>')
		}
	}

	const result = await safeLinkPreviewFetch('http://public.example/start', {
		timeoutMs: 1000,
		maxBytes: 1000,
		headers: { authorization: 'secret', accept: 'text/html' }
	})
	expect(result.body.toString()).toBe('<title>local fixture</title>')
	expect(result.url).toBe('http://public.example/next')
	expect(dnsLookups).toBe(2)
	expect(seenHeaders[0]?.authorization).toBeUndefined()
	expect(seenHeaders[0]?.accept).toBe('text/html')
})

it('rejects an oversized streamed response using real Node streams', async () => {
	handler = (_req, res) => {
		res.writeHead(200, { 'content-type': 'text/html' })
		res.write(Buffer.alloc(80))
		res.end(Buffer.alloc(80))
	}

	await expect(safeLinkPreviewFetch('http://public.example/', { timeoutMs: 1000, maxBytes: 100 })).rejects.toThrow(
		'too large'
	)
})

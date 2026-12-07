import { jest } from '@jest/globals'
import { EventEmitter } from 'events'
import { createRequire } from 'module'
import { Readable } from 'stream'

const require = createRequire(import.meta.url)
const realHttp = require('http') as typeof import('http')
const realDns = require('dns') as typeof import('dns')
type RequestOptions = {
	agent: boolean
	maxHeaderSize: number
	headers: Record<string, string>
	lookup: (host: string, options: { all: boolean }, callback: (error: Error | null) => void) => void
}
let addresses = [{ address: '8.8.8.8', family: 4 }]
let addressSequence: Array<typeof addresses> = []
let dnsStalled = false
let requests: Array<{ url: string; options: RequestOptions }> = []
let replies: Array<{ status?: number; headers?: Record<string, string>; body?: Buffer; stall?: boolean }> = []

jest.unstable_mockModule('dns', () => ({
	...realDns,
	lookup: (_host: string, _options: unknown, callback: (error: Error | null, addresses: unknown) => void) => {
		if (!dnsStalled) callback(null, addressSequence.shift() ?? addresses)
	}
}))

jest.unstable_mockModule('http', () => ({
	...realHttp,
	request: (url: URL, options: RequestOptions) => {
		requests.push({ url: url.toString(), options })
		const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void }
		req.destroy = () => {}

		req.end = () => {
			process.nextTick(() => {
				options.lookup(url.hostname, { all: true }, (error: Error | null) => {
					if (error) return req.emit('error', error)
					const reply = replies.shift() ?? {}
					const res = new Readable({
						read() {
							if (!reply.stall) {
								this.push(reply.body ?? Buffer.from('ok'))
								this.push(null)
							}
						}
					}) as Readable & { statusCode: number; headers: Record<string, string> }
					res.statusCode = reply.status ?? 200
					res.headers = reply.headers ?? {}
					req.emit('response', res)
				})
			})
		}

		return req
	}
}))

const { safeLinkPreviewFetch } = await import('../../Utils/safe-link-preview-fetch')

beforeEach(() => {
	addresses = [{ address: '8.8.8.8', family: 4 }]
	addressSequence = []
	dnsStalled = false
	requests = []
	replies = []
})

describe('safe link preview transport', () => {
	it('uses only validated DNS answers at connection time and disables agent reuse', async () => {
		replies.push({ body: Buffer.from('hello') })
		const result = await safeLinkPreviewFetch('http://example.com/path', { timeoutMs: 1000, maxBytes: 100 })
		expect(result.body.toString()).toBe('hello')
		expect(requests[0]!.options.agent).toBe(false)
		expect(requests[0]!.options.maxHeaderSize).toBe(16 * 1024)
	})

	it('rejects mixed DNS answers rather than choosing a public one', async () => {
		addresses = [
			{ address: '8.8.8.8', family: 4 },
			{ address: '127.0.0.1', family: 4 }
		]
		await expect(safeLinkPreviewFetch('http://example.com/', { timeoutMs: 1000, maxBytes: 100 })).rejects.toThrow(
			'Unsafe link preview DNS address'
		)
	})

	it.each([
		'http://127.0.0.1/',
		'http://[::ffff:7f00:1]/',
		'http://169.254.169.254/',
		'http://example.com:8080/',
		'http://user:pass@example.com/',
		'file:///etc/passwd'
	])('rejects unsafe literal URLs before opening a request: %s', async url => {
		await expect(safeLinkPreviewFetch(url, { timeoutMs: 1000, maxBytes: 100 })).rejects.toThrow(
			'Unsafe link preview URL'
		)
		expect(requests).toHaveLength(0)
	})

	it('does not follow 304 responses even when they include Location', async () => {
		replies.push({ status: 304, headers: { location: '/again' } })
		await expect(safeLinkPreviewFetch('http://example.com/', { timeoutMs: 1000, maxBytes: 100 })).rejects.toThrow(
			'HTTP status 304'
		)
		expect(requests).toHaveLength(1)
	})

	it('rejects redirects to a different or private host', async () => {
		replies.push({ status: 302, headers: { location: 'http://127.0.0.1/secret' } })
		await expect(safeLinkPreviewFetch('http://example.com/', { timeoutMs: 1000, maxBytes: 100 })).rejects.toThrow(
			'Unsafe link preview redirect'
		)
		expect(requests).toHaveLength(1)
	})

	it('rejects a DNS rebind on a same-host redirect', async () => {
		addressSequence = [[{ address: '8.8.8.8', family: 4 }], [{ address: '127.0.0.1', family: 4 }]]
		replies.push({ status: 302, headers: { location: '/again' } })
		await expect(safeLinkPreviewFetch('http://example.com/', { timeoutMs: 1000, maxBytes: 100 })).rejects.toThrow(
			'Unsafe link preview DNS address'
		)
		expect(requests).toHaveLength(2)
	})

	it('rechecks DNS and strips sensitive headers when redirecting to www', async () => {
		replies.push({ status: 302, headers: { location: 'http://www.example.com/next' } }, { body: Buffer.from('done') })
		await safeLinkPreviewFetch('http://example.com/', {
			timeoutMs: 1000,
			maxBytes: 100,
			headers: { authorization: 'secret', cookie: 'secret', 'x-api-key': 'secret', host: '127.0.0.1' }
		})
		expect(requests).toHaveLength(2)
		expect(requests[0]!.options.headers.host).toBeUndefined()
		expect(requests[0]!.options.headers.authorization).toBeUndefined()
		expect(requests[0]!.options.headers.cookie).toBeUndefined()
		expect(requests[0]!.options.headers['x-api-key']).toBeUndefined()
		expect(requests[1]!.options.headers.authorization).toBeUndefined()
		expect(requests[1]!.options.headers.cookie).toBeUndefined()
		expect(requests[1]!.options.headers['x-api-key']).toBeUndefined()
	})

	it('enforces the redirect limit', async () => {
		for (let i = 0; i < 6; i++) replies.push({ status: 302, headers: { location: '/next' } })
		await expect(safeLinkPreviewFetch('http://example.com/', { timeoutMs: 1000, maxBytes: 100 })).rejects.toThrow(
			'Invalid link preview redirect'
		)
		expect(requests).toHaveLength(6)
	})

	it('bounds DNS resolution time', async () => {
		dnsStalled = true
		await expect(safeLinkPreviewFetch('http://example.com/', { timeoutMs: 20, maxBytes: 100 })).rejects.toThrow(
			'timed out'
		)
	})

	it('bounds streamed bodies and times out stalled responses', async () => {
		replies.push({ body: Buffer.alloc(101) })
		await expect(safeLinkPreviewFetch('http://example.com/', { timeoutMs: 1000, maxBytes: 100 })).rejects.toThrow(
			'too large'
		)
		replies.push({ stall: true })
		await expect(safeLinkPreviewFetch('http://example.com/', { timeoutMs: 20, maxBytes: 100 })).rejects.toThrow(
			'timed out'
		)
	})
})

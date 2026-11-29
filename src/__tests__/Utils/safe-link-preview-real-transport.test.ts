import { jest } from '@jest/globals'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const realDns = require('dns') as typeof import('dns')
jest.unstable_mockModule('dns', () => ({
	...realDns,
	lookup: (_host: string, _options: unknown, callback: (error: Error | null, addresses: unknown) => void) => {
		process.nextTick(() => callback(null, [{ address: '127.0.0.1', family: 4 }]))
	}
}))
const { safeLinkPreviewFetch } = await import('../../Utils/safe-link-preview-fetch')

it('rejects private DNS answers through the actual Node HTTP request path before connection', async () => {
	await expect(safeLinkPreviewFetch('http://public.example/', { timeoutMs: 1000, maxBytes: 100 })).rejects.toThrow(
		'Unsafe link preview DNS address'
	)
})

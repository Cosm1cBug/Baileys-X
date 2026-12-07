import { jest } from '@jest/globals'
import type { WAMediaUploadFunction } from '../../Types'

const fetchPreview =
	jest.fn<(url: string, options: unknown) => Promise<{ url: string; headers: Record<string, string>; body: Buffer }>>()
const prepare = jest.fn<(message: unknown, options: unknown) => Promise<{ imageMessage: { jpegThumbnail: Buffer } }>>()
const thumbnail = jest.fn<(data: Buffer, width: number) => Promise<{ buffer: Buffer }>>()

jest.unstable_mockModule('../../Utils/safe-link-preview-fetch', () => ({ safeLinkPreviewFetch: fetchPreview }))
jest.unstable_mockModule('../../Utils/messages', () => ({ prepareWAMessageMedia: prepare }))
jest.unstable_mockModule('../../Utils/messages-media', () => ({ extractImageThumb: thumbnail }))
const { getUrlInfo } = await import('../../Utils/link-preview')

beforeEach(() => {
	fetchPreview.mockReset()
	prepare.mockReset()
	thumbnail.mockReset()
})

describe('link preview guarded fetch integration', () => {
	it('uses separately guarded image bytes for high-quality uploads without forwarding page credentials', async () => {
		fetchPreview.mockResolvedValueOnce({
			url: 'https://example.com/',
			headers: { 'content-type': 'text/html' },
			body: Buffer.from('<title>Example</title><meta property="og:image" content="https://images.example.com/a.jpg">')
		})
		const image = Buffer.from('image data')
		fetchPreview.mockResolvedValueOnce({ url: 'https://images.example.com/a.jpg', headers: {}, body: image })
		prepare.mockResolvedValue({ imageMessage: { jpegThumbnail: Buffer.from('thumbnail') } })
		const upload = jest.fn() as unknown as WAMediaUploadFunction
		const result = await getUrlInfo('https://example.com/', {
			thumbnailWidth: 192,
			fetchOpts: { timeout: 3000, headers: { authorization: 'secret' } },
			uploadImage: upload
		})
		expect(result?.title).toBe('Example')
		expect(fetchPreview).toHaveBeenCalledTimes(2)
		expect(fetchPreview.mock.calls[1]![1]).not.toHaveProperty('headers')
		expect(prepare.mock.calls[0]![0]).toEqual({ image })
	})

	it('does not fall back to direct image fetching if the guarded image is rejected', async () => {
		fetchPreview.mockResolvedValueOnce({
			url: 'https://example.com/',
			headers: { 'content-type': 'text/html' },
			body: Buffer.from('<title>Example</title><meta property="og:image" content="http://127.0.0.1/secret">')
		})
		fetchPreview.mockRejectedValueOnce(new Error('Unsafe link preview URL'))
		const result = await getUrlInfo('https://example.com/')
		expect(result?.title).toBe('Example')
		expect(result?.jpegThumbnail).toBeUndefined()
		expect(result?.originalThumbnailUrl).toBeUndefined()
		expect(prepare).not.toHaveBeenCalled()
		expect(thumbnail).not.toHaveBeenCalled()
	})

	it('retains text when thumbnail generation rejects with a non-Error', async () => {
		fetchPreview.mockResolvedValueOnce({
			url: 'https://example.com/',
			headers: { 'content-type': 'text/html' },
			body: Buffer.from('<title>Example</title><meta property="og:image" content="https://images.example.com/a.jpg">')
		})
		fetchPreview.mockRejectedValueOnce(null)
		const debug = jest.fn()
		const result = await getUrlInfo('https://example.com/', {
			thumbnailWidth: 192,
			fetchOpts: { timeout: 3000 },
			logger: { debug } as never
		})
		expect(result?.title).toBe('Example')
		expect(debug).toHaveBeenCalled()
	})

	it('rejects unsupported proxy mode rather than bypassing the guard', async () => {
		await expect(
			getUrlInfo('https://example.com/', {
				thumbnailWidth: 192,
				fetchOpts: { timeout: 3000, proxyUrl: 'http://proxy/' }
			})
		).rejects.toThrow('proxies are not supported')
		expect(fetchPreview).not.toHaveBeenCalled()
	})
})

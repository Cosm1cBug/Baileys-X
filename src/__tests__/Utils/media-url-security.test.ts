import { jest } from '@jest/globals'
import { downloadContentFromMessage, downloadEncryptedContent, getUrlFromDirectPath } from '../../Utils/messages-media'

describe('untrusted media URLs', () => {
	afterEach(() => jest.restoreAllMocks())

	it.each(['@evil.test/x', '//evil.test/x', '.evil.test/x', 'https://evil.test/x'])(
		'rejects directPath %j before fetching',
		async directPath => {
			const fetch = jest.spyOn(globalThis, 'fetch')
			await expect(downloadContentFromMessage({ directPath, mediaKey: Buffer.alloc(32) }, 'image')).rejects.toThrow(
				'Invalid media directPath'
			)
			expect(fetch).not.toHaveBeenCalled()
		}
	)

	it.each([
		'http://mmg.whatsapp.net/x',
		'https://mmg.whatsapp.net.evil.test/x',
		'https://user@mmg.whatsapp.net/x',
		'https://127.0.0.1/x'
	])('rejects sender-selected host %j without a direct path', async url => {
		const fetch = jest.spyOn(globalThis, 'fetch')
		await expect(downloadContentFromMessage({ url, mediaKey: Buffer.alloc(32) }, 'image')).rejects.toThrow()
		expect(fetch).not.toHaveBeenCalled()
	})

	it('falls back to the WhatsApp host when the message URL is untrusted', async () => {
		const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }))
		await expect(
			downloadContentFromMessage(
				{ url: 'https://evil.test/x', directPath: '/media', mediaKey: Buffer.alloc(32) },
				'image'
			)
		).rejects.toThrow()
		expect(fetch.mock.calls[0]?.[0]).toBe('https://mmg.whatsapp.net/media')
	})

	it('blocks a redirect to a non-media host before following it', async () => {
		const fetch = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } }))
		await expect(
			downloadEncryptedContent('https://mmg.whatsapp.net/media', {
				cipherKey: Buffer.alloc(32),
				iv: Buffer.alloc(16),
				macKey: Buffer.alloc(32)
			})
		).rejects.toThrow('Media redirect is not allowed')
		expect(fetch).toHaveBeenCalledTimes(1)
	})

	it('accepts only the explicitly trusted custom host without a direct path', async () => {
		const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }))
		await expect(
			downloadContentFromMessage({ url: 'https://custom.example/media', mediaKey: Buffer.alloc(32) }, 'image', {
				host: 'custom.example'
			})
		).rejects.toThrow('Failed to fetch stream')
		expect(fetch.mock.calls[0]?.[0]).toBe('https://custom.example/media')
		fetch.mockClear()
		await expect(
			downloadContentFromMessage(
				{ url: 'https://custom.example.evil.test/media', mediaKey: Buffer.alloc(32) },
				'image',
				{ host: 'custom.example' }
			)
		).rejects.toThrow()
		expect(fetch).not.toHaveBeenCalled()
	})

	it('does not follow a 304 location or construct an invalid Boom status', async () => {
		const fetch = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValue(new Response(null, { status: 304, headers: { location: '/elsewhere' } }))
		await expect(
			downloadEncryptedContent('https://mmg.whatsapp.net/media', {
				cipherKey: Buffer.alloc(32),
				iv: Buffer.alloc(16),
				macKey: Buffer.alloc(32)
			})
		).rejects.toMatchObject({ output: { statusCode: 502 }, data: { status: 304 } })
		expect(fetch).toHaveBeenCalledTimes(1)
	})

	it('strips credentials across permitted media-host redirects', async () => {
		const fetch = jest
			.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(
				new Response(null, { status: 302, headers: { location: 'https://other.whatsapp.net/media' } })
			)
			.mockResolvedValueOnce(new Response(null, { status: 404 }))
		await expect(
			downloadEncryptedContent(
				'https://mmg.whatsapp.net/media',
				{ cipherKey: Buffer.alloc(32), iv: Buffer.alloc(16), macKey: Buffer.alloc(32) },
				{ options: { headers: { authorization: 'secret', cookie: 'secret', 'proxy-authorization': 'secret' } } }
			)
		).rejects.toThrow()
		const first = new Headers(fetch.mock.calls[0]?.[1]?.headers)
		const second = new Headers(fetch.mock.calls[1]?.[1]?.headers)
		expect(first.get('authorization')).toBe('secret')
		for (const name of ['authorization', 'cookie', 'proxy-authorization']) expect(second.has(name)).toBe(false)
	})

	it('bounds redirect chains', async () => {
		const fetch = jest
			.spyOn(globalThis, 'fetch')
			.mockImplementation(async () => new Response(null, { status: 302, headers: { location: '/again' } }))
		await expect(
			downloadEncryptedContent('https://mmg.whatsapp.net/media', {
				cipherKey: Buffer.alloc(32),
				iv: Buffer.alloc(16),
				macKey: Buffer.alloc(32)
			})
		).rejects.toThrow('Media redirect is not allowed')
		expect(fetch).toHaveBeenCalledTimes(6)
	})

	it('keeps the configured host when a path contains backslashes', () => {
		expect(new URL(getUrlFromDirectPath('/\\evil.test/path')).host).toBe('mmg.whatsapp.net')
	})
})

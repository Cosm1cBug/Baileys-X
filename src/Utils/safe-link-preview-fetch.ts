import { lookup } from 'dns'
import { type IncomingHttpHeaders, type IncomingMessage, request as httpRequest } from 'http'
import { request as httpsRequest } from 'https'
import { isIP } from 'net'
import { performance } from 'perf_hooks'
import { isPublicPreviewAddress } from './preview-address'

// Based on link-preview safety ideas from velowa (https://github.com/7ucg/velowa) by Baron - velowa License.
const MAX_REDIRECTS = 5
const MAX_TIMEOUT_MS = 30_000

/** Fetch untrusted preview resources without following unvalidated DNS answers or redirects. */
export async function safeLinkPreviewFetch(
	input: string,
	{ timeoutMs, maxBytes, headers }: { timeoutMs: number; maxBytes: number; headers?: HeadersInit }
): Promise<{ url: string; headers: IncomingHttpHeaders; body: Buffer }> {
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
		throw new RangeError('Invalid link preview timeout')
	}

	if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new RangeError('Invalid link preview size limit')
	const deadline = performance.now() + timeoutMs
	let current = new URL(input)
	const suppliedHeaders = new Headers(headers)
	const requestHeaders = new Headers()
	// Shared HTTP options may contain credentials. Forward only preview-specific
	// negotiation headers to untrusted page hosts.
	for (const name of ['accept', 'accept-language', 'user-agent']) {
		const value = suppliedHeaders.get(name)
		if (value) requestHeaders.set(name, value)
	}

	requestHeaders.set('accept-encoding', 'identity')
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const hostname = current.hostname.replace(/^\[|\]$/g, '')
		if (
			(current.protocol !== 'http:' && current.protocol !== 'https:') ||
			current.username ||
			current.password ||
			(current.port && current.port !== (current.protocol === 'https:' ? '443' : '80')) ||
			(isIP(hostname) && !isPublicPreviewAddress(hostname))
		) {
			throw new Error('Unsafe link preview URL')
		}

		const remaining = deadline - performance.now()
		if (remaining <= 0) throw new Error('Link preview timed out')
		const response = await requestResource(current, requestHeaders, remaining, maxBytes)
		if ([301, 302, 303, 307, 308].includes(response.status)) {
			if (!response.location || hop === MAX_REDIRECTS) throw new Error('Invalid link preview redirect')
			const next = new URL(response.location, current)
			const from = current.hostname
			const to = next.hostname
			if (
				(current.protocol === 'https:' && next.protocol !== 'https:') ||
				!(from === to || from === `www.${to}` || to === `www.${from}`)
			) {
				throw new Error('Unsafe link preview redirect')
			}

			if (from !== to) {
				// Custom headers may contain credentials under arbitrary names.
				const headerNames: string[] = []
				requestHeaders.forEach((_value, key) => headerNames.push(key))
				for (const key of headerNames) requestHeaders.delete(key)
				requestHeaders.set('accept-encoding', 'identity')
			}

			current = next
			continue
		}

		if (response.status < 200 || response.status >= 300) throw new Error(`Link preview HTTP status ${response.status}`)
		return { url: current.toString(), headers: response.headers, body: response.body }
	}

	throw new Error('Too many link preview redirects')
}

async function requestResource(url: URL, headers: Headers, timeoutMs: number, maxBytes: number) {
	const fetch = url.protocol === 'https:' ? httpsRequest : httpRequest
	const requestHeaders: Record<string, string> = {}
	headers.forEach((value, key) => {
		requestHeaders[key] = value
	})
	return new Promise<{ status: number; location?: string; headers: IncomingHttpHeaders; body: Buffer }>(
		(resolve, reject) => {
			let response: IncomingMessage | undefined
			let done = false
			const finish = (
				error?: Error,
				result?: { status: number; location?: string; headers: IncomingHttpHeaders; body: Buffer }
			) => {
				if (done) return
				done = true
				clearTimeout(timer)
				if (error) {
					response?.destroy()
					req.destroy()
					reject(error)
				} else {
					resolve(result!)
				}
			}

			const req = fetch(url, {
				method: 'GET',
				agent: false,
				headers: requestHeaders,
				maxHeaderSize: 16 * 1024,
				lookup: (hostname, options, callback) => {
					lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
						if (error) return callback(error, '', 0)
						if (!addresses.length || addresses.some(item => !isPublicPreviewAddress(item.address))) {
							return callback(new Error('Unsafe link preview DNS address'), '', 0)
						}

						const usable = options.family ? addresses.filter(item => item.family === options.family) : addresses
						if (!usable.length) return callback(new Error('No suitable link preview DNS address'), '', 0)
						if (options.all) return callback(null, usable)
						const first = usable[0]!
						return callback(null, first.address, first.family)
					})
				}
			})
			const timer = setTimeout(() => finish(new Error('Link preview timed out')), timeoutMs)
			req.once('error', error => finish(error))
			req.once('response', res => {
				response = res
				const status = res.statusCode ?? 0
				if (status >= 300 && status < 400) {
					res.destroy()
					finish(undefined, { status, location: res.headers.location, headers: res.headers, body: Buffer.alloc(0) })
					return
				}

				const length = Number(res.headers['content-length'])
				if (Number.isFinite(length) && length > maxBytes) return finish(new Error('Link preview response too large'))
				if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') {
					return finish(new Error('Unsupported link preview content encoding'))
				}

				let received = 0
				const chunks: Buffer[] = []
				res.on('data', (chunk: Buffer) => {
					received += chunk.length
					if (received > maxBytes) return finish(new Error('Link preview response too large'))
					chunks.push(chunk)
				})
				res.once('error', error => finish(error))
				res.once('aborted', () => finish(new Error('Link preview response interrupted')))
				res.once('end', () => finish(undefined, { status, headers: res.headers, body: Buffer.concat(chunks) }))
			})
			req.end()
		}
	)
}

import type { WAMediaUploadFunction, WAUrlInfo } from '../Types'
import type { ILogger } from './logger'
import { prepareWAMessageMedia } from './messages'
import { extractImageThumb } from './messages-media'
import { safeLinkPreviewFetch } from './safe-link-preview-fetch'

const THUMBNAIL_WIDTH_PX = 192
const MAX_PAGE_BYTES = 2 * 1024 * 1024
const MAX_IMAGE_BYTES = 5 * 1024 * 1024

export type URLGenerationOptions = {
	thumbnailWidth: number
	fetchOpts: {
		/** Overall deadline for each preview page or image fetch in ms (maximum 30 seconds). */
		timeout: number
		/** Proxy fetches cannot currently be protected by the preview address policy. */
		proxyUrl?: string
		headers?: HeadersInit
	}
	uploadImage?: WAMediaUploadFunction
	logger?: ILogger
}

/** Fetches and parses a URL preview. Untrusted page and image URLs use the guarded transport. */
export const getUrlInfo = async (
	text: string,
	opts: URLGenerationOptions = {
		thumbnailWidth: THUMBNAIL_WIDTH_PX,
		fetchOpts: { timeout: 3000 }
	}
): Promise<WAUrlInfo | undefined> => {
	if (opts.fetchOpts.proxyUrl) throw new Error('Link preview proxies are not supported by the secure transport')
	const { getPreviewFromContent } = await import('link-preview-js')
	let previewLink = text
	if (!text.startsWith('https://') && !text.startsWith('http://')) previewLink = 'https://' + previewLink
	const page = await safeLinkPreviewFetch(previewLink, {
		timeoutMs: opts.fetchOpts.timeout,
		maxBytes: MAX_PAGE_BYTES,
		headers: opts.fetchOpts.headers
	})
	const headers: Record<string, string> = {}
	for (const [key, value] of Object.entries(page.headers)) {
		if (typeof value === 'string') headers[key] = value
		else if (Array.isArray(value)) headers[key] = value.join(', ')
	}

	const info = await getPreviewFromContent({ url: page.url, headers, data: page.body.toString('utf8') })
	if (!info || !('title' in info) || !info.title) return undefined
	const [image] = info.images
	const urlInfo: WAUrlInfo = {
		'canonical-url': info.url,
		'matched-text': text,
		title: info.title,
		description: info.description
	}

	if (image) {
		try {
			// Do not forward page credentials to a potentially unrelated image host.
			const imageData = await safeLinkPreviewFetch(image, {
				timeoutMs: opts.fetchOpts.timeout,
				maxBytes: MAX_IMAGE_BYTES
			})
			urlInfo.originalThumbnailUrl = imageData.url
			if (opts.uploadImage) {
				const { imageMessage } = await prepareWAMessageMedia(
					{ image: imageData.body },
					{ upload: opts.uploadImage, mediaTypeOverride: 'thumbnail-link' }
				)
				urlInfo.jpegThumbnail = imageMessage?.jpegThumbnail ? Buffer.from(imageMessage.jpegThumbnail) : undefined
				urlInfo.highQualityThumbnail = imageMessage || undefined
			} else {
				const thumbnail = (await extractImageThumb(imageData.body, opts.thumbnailWidth)).buffer
				urlInfo.jpegThumbnail = thumbnail.length ? thumbnail : undefined
			}
		} catch (error: unknown) {
			opts.logger?.debug({ err: error instanceof Error ? error.stack : error }, 'error in generating thumbnail')
		}
	}

	return urlInfo
}

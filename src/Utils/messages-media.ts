import { Boom } from '@hapi/boom'
import { execFile } from 'child_process'
import * as Crypto from 'crypto'
import { once } from 'events'
import { createReadStream, createWriteStream, promises as fs, WriteStream } from 'fs'
import type { Agent } from 'https'
import type { IAudioMetadata } from 'music-metadata'
import { tmpdir } from 'os'
import { join } from 'path'
import { pipeline, Readable, Transform } from 'stream'
import { URL } from 'url'
import { proto } from '../../WAProto/index.js'
import {
	DEFAULT_ORIGIN,
	MEDIA_HKDF_KEY_MAPPING,
	MEDIA_PATH_MAP,
	type MediaType,
	NEWSLETTER_MEDIA_PATH_MAP
} from '../Defaults'
import type {
	BaileysEventMap,
	DownloadableMessage,
	MediaConnInfo,
	MediaDecryptionKeyInfo,
	MessageType,
	SocketConfig,
	WAGenericMediaMessage,
	WAMediaUpload,
	WAMediaUploadFunction,
	WAMessageContent,
	WAMessageKey
} from '../Types'
import { type BinaryNode, getBinaryNodeChild, getBinaryNodeChildBuffer, jidNormalizedUser } from '../WABinary'
import { aesDecryptGCM, aesEncryptGCM, hkdf } from './crypto'
import { generateMessageIDV2 } from './generics'
import type { ILogger } from './logger'
import { verifiedMediaDownload } from './verified-media-download'

const getTmpFilesDirectory = () => tmpdir()

const getImageProcessingLibrary = async () => {
	const [jimp, sharp, napiImage] = await Promise.all([
		//@ts-ignore optional peer, may be absent
		import('jimp').catch(() => {}),
		//@ts-ignore optional peer, may be absent
		import('sharp').catch(() => {}),
		//@ts-ignore optional peer, may be absent
		import('@napi-rs/image').catch(() => {})
	])

	if (sharp) {
		return { sharp }
	}

	// @napi-rs/image: native speed without sharp's footprint (optional peer)
	if (napiImage && typeof napiImage.Transformer === 'function') {
		return { napiImage }
	}

	if (jimp) {
		return { jimp }
	}

	throw new Boom('No image processing library available')
}

export const hkdfInfoKey = (type: MediaType) => {
	const hkdfInfo = MEDIA_HKDF_KEY_MAPPING[type]
	return `WhatsApp ${hkdfInfo} Keys`
}

export const getRawMediaUploadData = async (media: WAMediaUpload, mediaType: MediaType, logger?: ILogger) => {
	const { stream } = await getStream(media)
	logger?.debug('got stream for raw upload')

	const hasher = Crypto.createHash('sha256')
	const filePath = join(tmpdir(), mediaType + generateMessageIDV2())
	const fileWriteStream = createWriteStream(filePath)

	let fileLength = 0
	try {
		for await (const data of stream) {
			fileLength += data.length
			hasher.update(data)
			if (!fileWriteStream.write(data)) {
				await once(fileWriteStream, 'drain')
			}
		}

		fileWriteStream.end()
		await once(fileWriteStream, 'finish')
		stream.destroy()
		const fileSha256 = hasher.digest()
		logger?.debug('hashed data for raw upload')
		return {
			filePath: filePath,
			fileSha256,
			fileLength
		}
	} catch (error) {
		fileWriteStream.destroy()
		stream.destroy()
		try {
			await fs.unlink(filePath)
		} catch {
			//
		}

		throw error
	}
}

/** generates all the keys required to encrypt/decrypt & sign a media message */
export async function getMediaKeys(
	buffer: Uint8Array | string | null | undefined,
	mediaType: MediaType
): Promise<MediaDecryptionKeyInfo> {
	if (!buffer) {
		throw new Boom('Cannot derive from empty media key')
	}

	if (typeof buffer === 'string') {
		buffer = Buffer.from(buffer.replace('data:;base64,', ''), 'base64')
	}

	// expand using HKDF to 112 bytes, also pass in the relevant app info
	const expandedMediaKey = hkdf(buffer, 112, { info: hkdfInfoKey(mediaType) })
	return {
		iv: expandedMediaKey.slice(0, 16),
		cipherKey: expandedMediaKey.slice(16, 48),
		macKey: expandedMediaKey.slice(48, 80)
	}
}

/** Extracts video thumb using FFMPEG */
const extractVideoThumb = async (
	path: string,
	destPath: string,
	time: string,
	size: { width: number; height: number }
) =>
	new Promise<void>((resolve, reject) => {
		// execFile (no shell): path/time/destPath stay single argv entries, so a
		// crafted file name or timestamp can never become shell syntax.
		execFile(
			'ffmpeg',
			['-ss', time, '-i', path, '-y', '-vf', `scale=${size.width}:-1`, '-vframes', '1', '-f', 'image2', destPath],
			err => {
				if (err) {
					reject(err)
				} else {
					resolve()
				}
			}
		)
	})

/**
 * Reads pixel dimensions straight from image headers (PNG, GIF, JPEG, WebP)
 * without decoding the image. Returns undefined for anything else, including
 * truncated headers. Used when no image-processing library is installed, so
 * senders still get width/height even though no thumbnail can be produced.
 */
export const getImageDimensions = (buffer: Buffer): { width: number; height: number } | undefined => {
	// PNG: 8-byte signature, then the IHDR chunk with BE uint32 width/height
	if (
		buffer.length >= 24 &&
		buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
	) {
		return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
	}

	// GIF: 6-byte header, then LE uint16 width/height
	if (buffer.length >= 10 && buffer.toString('ascii', 0, 3) === 'GIF') {
		return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) }
	}

	// WebP: RIFF container with a VP8 / VP8L / VP8X chunk
	if (buffer.length >= 20 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
		const chunk = buffer.toString('ascii', 12, 16)
		if (chunk === 'VP8X' && buffer.length >= 30) {
			// canvas width/height stored as LE uint24 minus one
			return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 }
		}

		if (chunk === 'VP8L' && buffer.length >= 25) {
			// 0x2f signature byte, then packed 14-bit (width-1) and 14-bit (height-1)
			const packed = buffer.readUInt32LE(21)
			return { width: (packed & 0x3fff) + 1, height: ((packed >> 14) & 0x3fff) + 1 }
		}

		if (chunk === 'VP8 ' && buffer.length >= 30) {
			// frame tag (3 bytes) + magic (3 bytes), then 14-bit LE dimensions
			return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff }
		}

		return undefined
	}

	// JPEG: walk the marker segments until a Start Of Frame marker shows up
	if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
		let offset = 2
		while (offset + 9 < buffer.length) {
			if (buffer[offset] !== 0xff) {
				offset += 1
				continue
			}

			const marker = buffer[offset + 1]!
			// SOF0/SOF1/SOF2: length(2) + precision(1) + height(2) + width(2)
			if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
				return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) }
			}

			// standalone markers (SOI, RSTn, TEM) carry no length field
			if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
				offset += 2
				continue
			}

			const segmentLength = buffer.readUInt16BE(offset + 2)
			if (segmentLength < 2) {
				return undefined
			}

			offset += 2 + segmentLength
		}
	}

	return undefined
}

export const extractImageThumb = async (bufferOrFilePath: Readable | Buffer | string, width = 32) => {
	// TODO: Move entirely to sharp, removing jimp as it supports readable streams
	// This will have positive speed and performance impacts as well as minimizing RAM usage.
	if (bufferOrFilePath instanceof Readable) {
		bufferOrFilePath = await toBuffer(bufferOrFilePath)
	}

	const lib = await getImageProcessingLibrary().catch(() => undefined)
	if (lib && 'sharp' in lib && typeof lib.sharp?.default === 'function') {
		const img = lib.sharp.default(bufferOrFilePath)
		const dimensions = await img.metadata()

		const buffer = await img.resize(width).jpeg({ quality: 50 }).toBuffer()
		return {
			buffer,
			original: {
				width: dimensions.width,
				height: dimensions.height
			}
		}
	} else if (lib && 'napiImage' in lib && typeof lib.napiImage?.Transformer === 'function') {
		const bytes = Buffer.isBuffer(bufferOrFilePath) ? bufferOrFilePath : await fs.readFile(bufferOrFilePath)
		const img = new lib.napiImage.Transformer(bytes)
		const dimensions = await img.metadata()
		const buffer = await img.resize(width, undefined, 0).jpeg(50)
		return {
			buffer,
			original: {
				width: dimensions.width,
				height: dimensions.height
			}
		}
	} else if (lib && 'jimp' in lib && typeof lib.jimp?.Jimp === 'object') {
		const jimp = await (lib.jimp.Jimp as any).read(bufferOrFilePath)
		const dimensions = {
			width: jimp.width,
			height: jimp.height
		}
		const buffer = await jimp
			.resize({ w: width, mode: lib.jimp.ResizeStrategy.BILINEAR })
			.getBuffer('image/jpeg', { quality: 50 })
		return {
			buffer,
			original: dimensions
		}
	} else {
		// No usable image-processing library (sharp/jimp missing or broken):
		// a thumbnail cannot be produced, but the dimensions can still be
		// read from the image headers so callers keep width/height. An empty
		// buffer signals "no thumbnail" to callers.
		const bytes = Buffer.isBuffer(bufferOrFilePath) ? bufferOrFilePath : await fs.readFile(bufferOrFilePath)
		const dimensions = getImageDimensions(bytes)
		if (!dimensions) {
			throw new Boom('No image processing library available')
		}

		return { buffer: Buffer.alloc(0), original: dimensions }
	}
}

export const encodeBase64EncodedStringForUpload = (b64: string) =>
	encodeURIComponent(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/\=+$/, ''))

/**
 * Top-left offset of the largest centred square crop of a `width` x `height`
 * image. Used so profile-picture cropping keeps the subject in frame instead
 * of cutting from the top-left corner.
 */
export const centerCropOffsets = (
	width: number,
	height: number,
	side = Math.min(width, height)
): { x: number; y: number } => ({
	x: Math.max(0, Math.floor((width - side) / 2)),
	y: Math.max(0, Math.floor((height - side) / 2))
})

export const generateProfilePicture = async (
	mediaUpload: WAMediaUpload,
	dimensions?: { width: number; height: number }
) => {
	let buffer: Buffer

	const { width: w = 640, height: h = 640 } = dimensions || {}

	if (Buffer.isBuffer(mediaUpload)) {
		buffer = mediaUpload
	} else {
		// Use getStream to handle all WAMediaUpload types (Buffer, Stream, URL)
		const { stream } = await getStream(mediaUpload)
		// Convert the resulting stream to a buffer
		buffer = await toBuffer(stream)
	}

	const lib = await getImageProcessingLibrary()
	let img: Promise<Buffer>
	if ('sharp' in lib && typeof lib.sharp?.default === 'function') {
		img = lib.sharp
			.default(buffer)
			.resize(w, h)
			.jpeg({
				quality: 50
			})
			.toBuffer()
	} else if ('napiImage' in lib && typeof lib.napiImage?.Transformer === 'function') {
		img = new lib.napiImage.Transformer(buffer).resize(w, h, 0).jpeg(50)
	} else if ('jimp' in lib && typeof lib.jimp?.Jimp === 'function') {
		const jimp = await (lib.jimp.Jimp as any).read(buffer)
		const min = Math.min(jimp.width, jimp.height)
		// centre-crop the longest side so non-square photos keep their subject
		const offsets = centerCropOffsets(jimp.width, jimp.height, min)
		const cropped = jimp.crop({ x: offsets.x, y: offsets.y, w: min, h: min })

		img = cropped.resize({ w, h, mode: lib.jimp.ResizeStrategy.BILINEAR }).getBuffer('image/jpeg', { quality: 50 })
	} else {
		throw new Boom('No image processing library available')
	}

	return {
		img: await img
	}
}

/** gets the SHA256 of the given media message */
export const mediaMessageSHA256B64 = (message: WAMessageContent) => {
	const media = Object.values(message)[0] as WAGenericMediaMessage
	return media?.fileSha256 && Buffer.from(media.fileSha256).toString('base64')
}

export async function getAudioDuration(buffer: Buffer | string | Readable) {
	const musicMetadata = await import('music-metadata')
	let metadata: IAudioMetadata
	const options = {
		duration: true
	}
	if (Buffer.isBuffer(buffer)) {
		metadata = await musicMetadata.parseBuffer(buffer, undefined, options)
	} else if (typeof buffer === 'string') {
		metadata = await musicMetadata.parseFile(buffer, options)
	} else {
		metadata = await musicMetadata.parseStream(buffer, undefined, options)
	}

	return metadata.format.duration
}

/**
	referenced from and modifying https://github.com/wppconnect-team/wa-js/blob/main/src/chat/functions/prepareAudioWaveform.ts
 */
export async function getAudioWaveform(buffer: Buffer | string | Readable, logger?: ILogger) {
	try {
		// @ts-ignore
		const { default: decoder } = await import('audio-decode')
		let audioData: Buffer
		if (Buffer.isBuffer(buffer)) {
			audioData = buffer
		} else if (typeof buffer === 'string') {
			const rStream = createReadStream(buffer)
			audioData = await toBuffer(rStream)
		} else {
			audioData = await toBuffer(buffer)
		}

		const audioBuffer = await decoder(audioData)

		const rawData = audioBuffer.getChannelData(0) // We only need to work with one channel of data
		const samples = 64 // Number of samples we want to have in our final data set
		const blockSize = Math.floor(rawData.length / samples) // the number of samples in each subdivision
		const filteredData: number[] = []
		for (let i = 0; i < samples; i++) {
			const blockStart = blockSize * i // the location of the first sample in the block
			let sum = 0
			for (let j = 0; j < blockSize; j++) {
				sum = sum + Math.abs(rawData[blockStart + j]) // find the sum of all the samples in the block
			}

			filteredData.push(sum / blockSize) // divide the sum by the block size to get the average
		}

		// This guarantees that the largest data point will be set to 1, and the rest of the data will scale proportionally.
		const multiplier = Math.pow(Math.max(...filteredData), -1)
		const normalizedData = filteredData.map(n => n * multiplier)

		// Generate waveform like WhatsApp
		const waveform = new Uint8Array(normalizedData.map(n => Math.floor(100 * n)))

		return waveform
	} catch (e) {
		logger?.debug('Failed to generate waveform: ' + e)
	}
}

export const toReadable = (buffer: Buffer) => {
	const readable = new Readable({ read: () => {} })
	readable.push(buffer)
	readable.push(null)
	return readable
}

export const toBuffer = async (stream: Readable) => {
	const chunks: Buffer[] = []
	for await (const chunk of stream) {
		chunks.push(chunk)
	}

	stream.destroy()
	// Buffer.concat copies every byte again; skip it when there is one chunk
	return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
}

export const getStream = async (item: WAMediaUpload, opts?: RequestInit & { maxContentLength?: number }) => {
	if (Buffer.isBuffer(item)) {
		return { stream: toReadable(item), type: 'buffer' } as const
	}

	if ('stream' in item) {
		return { stream: item.stream, type: 'readable' } as const
	}

	const urlStr = item.url.toString()

	if (urlStr.startsWith('data:')) {
		const buffer = Buffer.from(urlStr.split(',')[1]!, 'base64')
		return { stream: toReadable(buffer), type: 'buffer' } as const
	}

	if (urlStr.startsWith('http://') || urlStr.startsWith('https://')) {
		return { stream: await getHttpStream(item.url, opts), type: 'remote' } as const
	}

	return { stream: createReadStream(item.url), type: 'file' } as const
}

/** generates a thumbnail for a given media, if required */
export async function generateThumbnail(
	file: string,
	mediaType: 'video' | 'image',
	options: {
		logger?: ILogger
	}
) {
	let thumbnail: string | undefined
	let originalImageDimensions: { width: number; height: number } | undefined
	if (mediaType === 'image') {
		const { buffer, original } = await extractImageThumb(file)
		// an empty buffer means no image library was available to downscale
		thumbnail = buffer.length ? buffer.toString('base64') : undefined
		if (original.width && original.height) {
			originalImageDimensions = {
				width: original.width,
				height: original.height
			}
		}
	} else if (mediaType === 'video') {
		const imgFilename = join(getTmpFilesDirectory(), generateMessageIDV2() + '.jpg')
		try {
			await extractVideoThumb(file, imgFilename, '00:00:00', { width: 32, height: 32 })
			const buff = await fs.readFile(imgFilename)
			thumbnail = buff.toString('base64')

			await fs.unlink(imgFilename)
		} catch (err) {
			options.logger?.debug('could not generate video thumb: ' + err)
		}
	}

	return {
		thumbnail,
		originalImageDimensions
	}
}

/** Default time to wait for response headers when fetching remote media (ms). */
export const DEFAULT_HTTP_FETCH_TIMEOUT_MS = 30_000

/**
 * Default cap on remote media bodies fetched through `getHttpStream` (512 MiB).
 * Generous enough for legitimate WhatsApp media, small enough to stop a hostile
 * or broken server from exhausting memory/disk. Override per call with
 * `maxContentLength` (`Infinity` disables the cap).
 */
export const DEFAULT_HTTP_MAX_CONTENT_LENGTH_BYTES = 512 * 1024 * 1024

export type HttpStreamOptions = RequestInit & {
	isStream?: true
	/** Max response body size in bytes; `Infinity` disables the cap. */
	maxContentLength?: number
	/** Time to wait for response headers in ms (the body itself is not timed). 0 / `Infinity` disables. */
	timeoutMs?: number
	/** Restrict redirect targets for untrusted media URLs. */
	isAllowedRedirect?: (url: URL) => boolean
}

export const getHttpStream = async (url: string | URL, options: HttpStreamOptions = {}) => {
	const {
		timeoutMs = DEFAULT_HTTP_FETCH_TIMEOUT_MS,
		maxContentLength = DEFAULT_HTTP_MAX_CONTENT_LENGTH_BYTES,
		signal: callerSignal,
		isAllowedRedirect,
		...fetchOptions
	} = options

	// The timeout covers connect + response headers only; it is cleared once the
	// response arrives so long downloads are bounded by size, not wall-clock.
	const controller = new AbortController()
	const onCallerAbort = () => controller.abort(callerSignal?.reason)
	let timeout: NodeJS.Timeout | undefined
	if (callerSignal?.aborted) {
		controller.abort(callerSignal.reason)
	} else {
		callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
		if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
			timeout = setTimeout(
				() => controller.abort(new Error(`timed out after ${timeoutMs}ms waiting for response from ${url}`)),
				timeoutMs
			)
		}
	}

	let response: Response
	try {
		let current = new URL(url.toString())
		const initialOrigin = current.origin
		for (let redirects = 0; ; redirects++) {
			const headers = new Headers(fetchOptions.headers)
			if (current.origin !== initialOrigin) {
				headers.delete('authorization')
				headers.delete('cookie')
				headers.delete('proxy-authorization')
			}

			response = await fetch(current.toString(), {
				...fetchOptions,
				method: 'GET',
				headers,
				signal: controller.signal,
				redirect: isAllowedRedirect ? 'manual' : fetchOptions.redirect
			})
			const location = response.headers.get('location')
			if (!isAllowedRedirect || ![301, 302, 303, 307, 308].includes(response.status) || !location) break
			if (response.body instanceof Readable) response.body.destroy()
			else if (response.body) void response.body.cancel().catch(() => {})
			const next = new URL(location, current)
			if (redirects >= 5 || !isAllowedRedirect(next))
				throw new Boom('Media redirect is not allowed', { statusCode: 400 })
			current = next
		}
	} finally {
		if (timeout) clearTimeout(timeout)
		callerSignal?.removeEventListener('abort', onCallerAbort)
	}

	const cancelResponseBody = () => {
		// Stop the transport immediately on early rejection. Cancellation is
		// initiated without waiting on a potentially stalled underlying stream.
		controller.abort()
		if (response.body instanceof Readable) {
			response.body.destroy()
		} else if (response.body) {
			void response.body.cancel().catch(() => {})
		}
	}

	if (!response.ok) {
		cancelResponseBody()
		throw new Boom(`Failed to fetch stream from ${url}`, {
			statusCode: response.status >= 400 ? response.status : 502,
			data: { url, status: response.status }
		})
	}

	const declaredLength = Number(response.headers.get('content-length'))
	if (Number.isFinite(maxContentLength) && Number.isFinite(declaredLength) && declaredLength > maxContentLength) {
		cancelResponseBody()
		throw new Boom(`content length ${declaredLength} exceeds max ${maxContentLength} when fetching \"${url}\"`, {
			statusCode: 413,
			data: { url, maxContentLength }
		})
	}

	// @ts-ignore Node18+ Readable.fromWeb exists
	const body: Readable = response.body instanceof Readable ? response.body : Readable.fromWeb(response.body as any)

	if (!Number.isFinite(maxContentLength)) {
		return body
	}

	// Chunked responses may not declare a length, so enforce the cap while streaming.
	// pipeline (not pipe) so source errors and consumer cancellation propagate both ways.
	let received = 0
	return pipeline(
		body,
		new Transform({
			transform(chunk: Buffer, _encoding, callback) {
				received += chunk.length
				if (received > maxContentLength) {
					callback(
						new Boom(`content length exceeded max ${maxContentLength} when fetching \"${url}\"`, {
							statusCode: 413,
							data: { url, maxContentLength }
						})
					)
					return
				}

				callback(null, chunk)
			}
		}),
		() => {}
	)
}

type EncryptedStreamOptions = {
	saveOriginalFileIfRequired?: boolean
	logger?: ILogger
	opts?: RequestInit
}

export const encryptedStream = async (
	media: WAMediaUpload,
	mediaType: MediaType,
	{ logger, saveOriginalFileIfRequired, opts }: EncryptedStreamOptions = {}
) => {
	const { stream, type } = await getStream(media, opts)

	logger?.debug('fetched media stream')

	const mediaKey = Crypto.randomBytes(32)
	const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, mediaType)

	const encFilePath = join(getTmpFilesDirectory(), mediaType + generateMessageIDV2() + '-enc')
	const encFileWriteStream = createWriteStream(encFilePath)

	let originalFileStream: WriteStream | undefined
	let originalFilePath: string | undefined

	if (saveOriginalFileIfRequired) {
		originalFilePath = join(getTmpFilesDirectory(), mediaType + generateMessageIDV2() + '-original')
		originalFileStream = createWriteStream(originalFilePath)
	}

	let fileLength = 0
	const aes = Crypto.createCipheriv('aes-256-cbc', cipherKey, iv)
	const hmac = Crypto.createHmac('sha256', macKey!).update(iv)
	const sha256Plain = Crypto.createHash('sha256')
	const sha256Enc = Crypto.createHash('sha256')

	const onChunk = async (buff: Buffer) => {
		sha256Enc.update(buff)
		hmac.update(buff)
		// Handle backpressure: if write returns false, wait for drain
		if (!encFileWriteStream.write(buff)) {
			await once(encFileWriteStream, 'drain')
		}
	}

	try {
		for await (const data of stream) {
			fileLength += data.length

			if (
				type === 'remote' &&
				(opts as any)?.maxContentLength &&
				fileLength + data.length > (opts as any).maxContentLength
			) {
				throw new Boom(`content length exceeded when encrypting "${type}"`, {
					data: { media, type }
				})
			}

			if (originalFileStream) {
				if (!originalFileStream.write(data)) {
					await once(originalFileStream, 'drain')
				}
			}

			sha256Plain.update(data)
			await onChunk(aes.update(data))
		}

		await onChunk(aes.final())

		const mac = hmac.digest().slice(0, 10)
		sha256Enc.update(mac)

		const fileSha256 = sha256Plain.digest()
		const fileEncSha256 = sha256Enc.digest()

		encFileWriteStream.write(mac)

		const encFinishPromise = once(encFileWriteStream, 'finish')
		const originalFinishPromise = originalFileStream ? once(originalFileStream, 'finish') : Promise.resolve()

		encFileWriteStream.end()
		originalFileStream?.end?.()
		stream.destroy()

		// Wait for write streams to fully flush to disk
		// This helps reduce memory pressure by allowing OS to release buffers
		await encFinishPromise
		await originalFinishPromise

		logger?.debug('encrypted data successfully')

		return {
			mediaKey,
			originalFilePath,
			encFilePath,
			mac,
			fileEncSha256,
			fileSha256,
			fileLength
		}
	} catch (error) {
		// destroy all streams with error
		encFileWriteStream.destroy()
		originalFileStream?.destroy?.()
		aes.destroy()
		hmac.destroy()
		sha256Plain.destroy()
		sha256Enc.destroy()
		stream.destroy()

		try {
			await fs.unlink(encFilePath)
			if (originalFilePath) {
				await fs.unlink(originalFilePath)
			}
		} catch (err) {
			logger?.error({ err }, 'failed deleting tmp files')
		}

		throw error
	}
}

export const DEF_MEDIA_HOST = 'mmg.whatsapp.net'

export type MediaDownloadOptions = {
	startByte?: number
	endByte?: number
	options?: RequestInit
	/** Optional media host override; falls back to DEF_MEDIA_HOST when not provided. */
	host?: string
	/** Maximum bytes reserved for one encrypted download (at most 512 MiB). */
	maxVerifiedMediaBytes?: number
	/** Overall body verification and delivery timeout (at most ten minutes). */
	verifiedMediaTimeoutMs?: number
}

export const getUrlFromDirectPath = (directPath: string, host: string = DEF_MEDIA_HOST) => {
	if (typeof directPath !== 'string' || !directPath.startsWith('/') || directPath.startsWith('//')) {
		throw new Boom('Invalid media directPath', { statusCode: 400 })
	}

	const url = `https://${host}${directPath}`
	try {
		const parsed = new URL(url)
		const expected = new URL(`https://${host}`)
		if (parsed.protocol !== 'https:' || parsed.host !== expected.host || parsed.username || parsed.password)
			throw new Error()
	} catch {
		throw new Boom('Invalid media URL', { statusCode: 400 })
	}

	return url
}

export const isWhatsAppMediaHost = (host: string) => {
	const hostname = host.toLowerCase()
	return hostname !== 'a.whatsapp.net' && hostname.endsWith('.whatsapp.net')
}

const parseTrustedMediaUrl = (url: string | null | undefined, trustedHost?: string): URL | undefined => {
	if (!url) return undefined
	try {
		const parsed = new URL(url)
		if (
			parsed.protocol !== 'https:' ||
			parsed.port ||
			parsed.username ||
			parsed.password ||
			(!isWhatsAppMediaHost(parsed.hostname) && parsed.host !== trustedHost)
		)
			return undefined
		return parsed
	} catch {
		return undefined
	}
}

export const downloadContentFromMessage = async (
	{ mediaKey, directPath, url, fileSha256, fileEncSha256 }: DownloadableMessage,
	type: MediaType,
	opts: MediaDownloadOptions = {}
) => {
	// Message-controlled URLs may not choose an arbitrary media host.
	const trustedUrl = parseTrustedMediaUrl(url, opts.host)
	const downloadUrl = directPath
		? getUrlFromDirectPath(directPath, opts.host ?? trustedUrl?.host)
		: trustedUrl?.toString()
	if (!downloadUrl) {
		throw new Boom('No valid media URL or directPath present in message', { statusCode: 400 })
	}

	const keys = await getMediaKeys(mediaKey, type)

	return downloadEncryptedContent(downloadUrl, keys, opts, { fileSha256, fileEncSha256 })
}

/** Downloads and authenticates the entire encrypted object before releasing plaintext.
 * Byte ranges are selected only after the full object has been verified.
 */
export const downloadEncryptedContent = async (
	downloadUrl: string,
	keys: MediaDecryptionKeyInfo,
	{ startByte, endByte, options, maxVerifiedMediaBytes, verifiedMediaTimeoutMs }: MediaDownloadOptions = {},
	hashes: { fileSha256?: Uint8Array | null; fileEncSha256?: Uint8Array | null } = {}
) => {
	if (!keys.macKey) throw new Error('Media MAC key is required for verified downloads')
	const headers = new Headers(options?.headers)
	// A partial ciphertext response cannot authenticate the entire object.
	headers.delete('range')
	headers.set('Origin', DEFAULT_ORIGIN)
	const initialHost = new URL(downloadUrl).host
	const source = await getHttpStream(downloadUrl, {
		...options,
		headers,
		isAllowedRedirect: next =>
			next.protocol === 'https:' &&
			!next.username &&
			!next.password &&
			(next.host === initialHost || (!next.port && isWhatsAppMediaHost(next.hostname)))
	})
	try {
		return verifiedMediaDownload(source, keys, {
			startByte,
			endByte,
			maxBytes: maxVerifiedMediaBytes,
			timeoutMs: verifiedMediaTimeoutMs,
			signal: options?.signal,
			...hashes
		})
	} catch (error) {
		source.destroy()
		throw error
	}
}

export function extensionForMediaMessage(message: WAMessageContent) {
	const getExtension = (mimetype: string) => mimetype.split(';')[0]?.split('/')[1]
	const type = Object.keys(message)[0] as Exclude<MessageType, 'toJSON'>
	let extension: string
	if (type === 'locationMessage' || type === 'liveLocationMessage' || type === 'productMessage') {
		extension = '.jpeg'
	} else {
		const messageContent = message[type] as WAGenericMediaMessage
		extension = getExtension(messageContent.mimetype!)!
	}

	return extension
}

const isNodeRuntime = (): boolean => {
	return (
		typeof process !== 'undefined' &&
		process.versions?.node !== null &&
		typeof process.versions.bun === 'undefined' &&
		typeof (globalThis as any).Deno === 'undefined'
	)
}

type MediaUploadResult = {
	url?: string
	direct_path?: string
	meta_hmac?: string
	ts?: number
	fbid?: number
	handle?: string
	thumbnail_info?: {
		thumbnail_direct_path?: string
		thumbnail_sha256?: string
	}
}

export type UploadParams = {
	url: string
	filePath: string
	headers: Record<string, string>
	timeoutMs?: number
	agent?: Agent
}

export const uploadWithNodeHttp = async (
	{ url, filePath, headers, timeoutMs, agent }: UploadParams,
	redirectCount = 0
): Promise<MediaUploadResult | undefined> => {
	if (redirectCount > 5) {
		throw new Error('Too many redirects')
	}

	const parsedUrl = new URL(url)
	const httpModule = parsedUrl.protocol === 'https:' ? await import('https') : await import('http')

	// Get file size for Content-Length header (required for Node.js streaming)
	const fileStats = await fs.stat(filePath)
	const fileSize = fileStats.size

	return new Promise((resolve, reject) => {
		const req = httpModule.request(
			{
				hostname: parsedUrl.hostname,
				port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
				path: parsedUrl.pathname + parsedUrl.search,
				method: 'POST',
				headers: {
					...headers,
					'Content-Length': fileSize
				},
				agent,
				timeout: timeoutMs
			},
			res => {
				// Handle redirects (3xx)
				if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
					res.resume() // Consume response to free resources
					const newUrl = new URL(res.headers.location, url).toString()
					resolve(
						uploadWithNodeHttp(
							{
								url: newUrl,
								filePath,
								headers,
								timeoutMs,
								agent
							},
							redirectCount + 1
						)
					)
					return
				}

				let body = ''
				res.on('data', chunk => (body += chunk))
				res.on('end', () => {
					try {
						resolve(JSON.parse(body))
					} catch {
						resolve(undefined)
					}
				})
			}
		)

		req.on('error', reject)
		req.on('timeout', () => {
			req.destroy()
			reject(new Error('Upload timeout'))
		})

		const stream = createReadStream(filePath)
		stream.pipe(req)
		stream.on('error', err => {
			req.destroy()
			reject(err)
		})
	})
}

// Native fetch only accepts Undici-style dispatchers, not generic https Agents.
const isFetchDispatcher = (agent: UploadParams['agent']) =>
	typeof (agent as { dispatch?: unknown } | undefined)?.dispatch === 'function'

const uploadWithFetch = async ({
	url,
	filePath,
	headers,
	timeoutMs,
	agent
}: UploadParams): Promise<MediaUploadResult | undefined> => {
	// Convert Node.js Readable to Web ReadableStream
	const nodeStream = createReadStream(filePath)
	const webStream = Readable.toWeb(nodeStream) as ReadableStream
	const dispatcher = isFetchDispatcher(agent) ? agent : undefined

	const response = await fetch(url, {
		...(dispatcher ? { dispatcher } : {}),
		method: 'POST',
		body: webStream,
		headers,
		duplex: 'half',
		signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined
	})

	try {
		return (await response.json()) as MediaUploadResult
	} catch {
		return undefined
	}
}

/**
 * Uploads media to WhatsApp servers.
 *
 * ## Why we have two upload implementations:
 *
 * Node.js's native `fetch` (powered by undici) has a known bug where it buffers
 * the entire request body in memory before sending, even when using streams.
 * This causes memory issues with large files (e.g., 1GB file = 1GB+ memory usage).
 * See: https://github.com/nodejs/undici/issues/4058
 *
 * Other runtimes (Bun, Deno, browsers) correctly stream the request body without
 * buffering, so we can use the web-standard Fetch API there — unless a generic
 * https Agent (e.g. a proxy agent passed as `fetchAgent`) is set. fetch can't use
 * those, so the upload would silently skip the proxy; node:https honors them.
 *
 * ## Future considerations:
 * Once the undici bug is fixed, we can simplify this to use only the Fetch API
 * across all runtimes. Monitor the GitHub issue for updates.
 */
const uploadMedia = async (params: UploadParams, logger?: ILogger): Promise<MediaUploadResult | undefined> => {
	const hasHttpsAgent = !!params.agent && !isFetchDispatcher(params.agent)
	if (isNodeRuntime() || hasHttpsAgent) {
		logger?.debug({ hasHttpsAgent }, 'Using Node.js https module for upload')
		return uploadWithNodeHttp(params)
	} else {
		logger?.debug('Using web-standard Fetch API for upload')
		return uploadWithFetch(params)
	}
}

// Upload handles for newsletter media, keyed by directPath and consumed when
// sending to channels. The server requires the newsletter upload `handle` as
// `media_id` on the <message> node (see whatsmeow's sendNewsletter); without
// it media like voice notes is rejected with ACK error 479.
// Only newsletter uploads are stored here (see prepareWAMessageMedia), so
// regular-chat uploads never accumulate entries.
const newsletterMediaHandleMap = new Map<string, string>()

/** Stores the upload handle of a newsletter media upload, keyed by directPath. */
export const setNewsletterMediaHandle = (directPath: string, handle: string) => {
	newsletterMediaHandleMap.set(directPath, handle)
}

/** Returns and removes the stored upload handle for a directPath, if any. */
export const takeNewsletterMediaHandle = (directPath?: string | null): string | undefined => {
	if (!directPath) {
		return undefined
	}

	const handle = newsletterMediaHandleMap.get(directPath)
	if (handle) {
		newsletterMediaHandleMap.delete(directPath)
	}

	return handle
}

export const getWAUploadToServer = (
	{ customUploadHosts, fetchAgent, logger, options }: SocketConfig,
	refreshMediaConn: (force: boolean) => Promise<MediaConnInfo>
): WAMediaUploadFunction => {
	return async (filePath, { mediaType, fileEncSha256B64, timeoutMs, newsletter }) => {
		// send a query JSON to obtain the url & auth token to upload our media
		let uploadInfo = await refreshMediaConn(false)

		let urls:
			| {
					mediaUrl: string
					directPath: string
					meta_hmac?: string
					ts?: number
					fbid?: number
					handle?: string
					thumbnailDirectPath?: string
					thumbnailSha256?: string
			  }
			| undefined
		const hosts = [...customUploadHosts, ...uploadInfo.hosts]

		fileEncSha256B64 = encodeBase64EncodedStringForUpload(fileEncSha256B64)

		// Prepare common headers
		const customHeaders = (() => {
			const hdrs = options?.headers
			if (!hdrs) return {}
			return Array.isArray(hdrs) ? Object.fromEntries(hdrs) : (hdrs as Record<string, string>)
		})()

		const headers = {
			...customHeaders,
			'Content-Type': 'application/octet-stream',
			Origin: DEFAULT_ORIGIN
		}

		for (const { hostname } of hosts) {
			logger.debug(`uploading to "${hostname}"`)

			const auth = encodeURIComponent(uploadInfo.auth)
			// newsletter uploads use dedicated endpoints which can generate
			// a server-side thumbnail (used for channel media previews)
			const mediaPathMap = newsletter ? NEWSLETTER_MEDIA_PATH_MAP : MEDIA_PATH_MAP
			const serverThumb = newsletter ? '&server_thumb_gen=1' : ''
			const url = `https://${hostname}${mediaPathMap[mediaType]}/${fileEncSha256B64}?auth=${auth}&token=${fileEncSha256B64}${serverThumb}`

			let result: MediaUploadResult | undefined
			try {
				result = await uploadMedia(
					{
						url,
						filePath,
						headers,
						timeoutMs,
						agent: fetchAgent
					},
					logger
				)

				if (result?.url || result?.direct_path) {
					urls = {
						mediaUrl: result.url!,
						directPath: result.direct_path!,
						meta_hmac: result.meta_hmac,
						fbid: result.fbid,
						ts: result.ts,
						handle: result.handle,
						thumbnailDirectPath: result.thumbnail_info?.thumbnail_direct_path,
						thumbnailSha256: result.thumbnail_info?.thumbnail_sha256
					}
					break
				} else {
					uploadInfo = await refreshMediaConn(true)
					throw new Error(`upload failed, reason: ${JSON.stringify(result)}`)
				}
			} catch (error: any) {
				const isLast = hostname === hosts[uploadInfo.hosts.length - 1]?.hostname
				logger.warn(
					{ trace: error?.stack, uploadResult: result },
					`Error in uploading to ${hostname} ${isLast ? '' : ', retrying...'}`
				)
			}
		}

		if (!urls) {
			throw new Boom('Media upload failed on all hosts', { statusCode: 500 })
		}

		return urls
	}
}

const getMediaRetryKey = (mediaKey: Uint8Array | string) => {
	// accept the base64 form getMediaKeys accepts, e.g. a message persisted as JSON
	if (typeof mediaKey === 'string') {
		mediaKey = Buffer.from(mediaKey.replace('data:;base64,', ''), 'base64')
	}

	return hkdf(mediaKey, 32, { info: 'WhatsApp Media Retry Notification' })
}

/**
 * Generate a binary node that will request the phone to re-upload the media & return the newly uploaded URL
 */
export const encryptMediaRetryRequest = (key: WAMessageKey, mediaKey: Uint8Array | string, meId: string) => {
	const recp: proto.IServerErrorReceipt = { stanzaId: key.id }
	const recpBuffer = proto.ServerErrorReceipt.encode(recp).finish()

	const iv = Crypto.randomBytes(12)
	const retryKey = getMediaRetryKey(mediaKey)
	const ciphertext = aesEncryptGCM(recpBuffer, retryKey, iv, Buffer.from(key.id!))

	const req: BinaryNode = {
		tag: 'receipt',
		attrs: {
			id: key.id!,
			to: jidNormalizedUser(meId),
			type: 'server-error'
		},
		content: [
			// this encrypt node is actually pretty useless
			// the media is returned even without this node
			// keeping it here to maintain parity with WA Web
			{
				tag: 'encrypt',
				attrs: {},
				content: [
					{ tag: 'enc_p', attrs: {}, content: ciphertext },
					{ tag: 'enc_iv', attrs: {}, content: iv }
				]
			},
			{
				tag: 'rmr',
				attrs: {
					jid: key.remoteJid!,
					from_me: (!!key.fromMe).toString(),
					// @ts-ignore
					participant: key.participant || undefined
				}
			}
		]
	}

	return req
}

export const decodeMediaRetryNode = (node: BinaryNode) => {
	const rmrNode = getBinaryNodeChild(node, 'rmr')!

	const event: BaileysEventMap['messages.media-update'][number] = {
		key: {
			id: node.attrs.id,
			remoteJid: rmrNode.attrs.jid,
			fromMe: rmrNode.attrs.from_me === 'true',
			participant: rmrNode.attrs.participant
		}
	}

	const errorNode = getBinaryNodeChild(node, 'error')
	if (errorNode) {
		const errorCode = +errorNode.attrs.code!
		event.error = new Boom(`Failed to re-upload media (${errorCode})`, {
			data: errorNode.attrs,
			statusCode: getStatusCodeForMediaRetry(errorCode)
		})
	} else {
		const encryptedInfoNode = getBinaryNodeChild(node, 'encrypt')
		const ciphertext = getBinaryNodeChildBuffer(encryptedInfoNode, 'enc_p')
		const iv = getBinaryNodeChildBuffer(encryptedInfoNode, 'enc_iv')
		if (ciphertext && iv) {
			event.media = { ciphertext, iv }
		} else {
			event.error = new Boom('Failed to re-upload media (missing ciphertext)', { statusCode: 404 })
		}
	}

	return event
}

export const decryptMediaRetryData = (
	{ ciphertext, iv }: { ciphertext: Uint8Array; iv: Uint8Array },
	mediaKey: Uint8Array | string,
	msgId: string
) => {
	const retryKey = getMediaRetryKey(mediaKey)
	const plaintext = aesDecryptGCM(ciphertext, retryKey, iv, Buffer.from(msgId))
	return proto.MediaRetryNotification.decode(plaintext)
}

export const getStatusCodeForMediaRetry = (code: number) =>
	MEDIA_RETRY_STATUS_MAP[code as proto.MediaRetryNotification.ResultType]

const MEDIA_RETRY_STATUS_MAP = {
	[proto.MediaRetryNotification.ResultType.SUCCESS]: 200,
	[proto.MediaRetryNotification.ResultType.DECRYPTION_ERROR]: 412,
	[proto.MediaRetryNotification.ResultType.NOT_FOUND]: 404,
	[proto.MediaRetryNotification.ResultType.GENERAL_ERROR]: 418
} as const

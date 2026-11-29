import * as Crypto from 'crypto'
import { createReadStream, createWriteStream, promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PassThrough, Readable, Transform, Writable } from 'stream'
import { pipeline } from 'stream/promises'
import type { MediaDecryptionKeyInfo } from '../Types'
import { MediaCiphertextVerifier, MediaIntegrityError } from './media-integrity'

/** Maximum aggregate temporary ciphertext storage for verified downloads in this process. */
export const MAX_VERIFIED_MEDIA_STORAGE_BYTES = 512 * 1024 * 1024
export const DEFAULT_VERIFIED_MEDIA_TIMEOUT_MS = 10 * 60 * 1000
let reservedBytes = 0

export type VerifiedMediaOptions = {
	startByte?: number
	endByte?: number
	maxBytes?: number
	timeoutMs?: number
	signal?: AbortSignal | null
	fileSha256?: Uint8Array | null
	fileEncSha256?: Uint8Array | null
}

/** Authenticate the complete object before emitting any plaintext, including for range requests. */
export function verifiedMediaDownload(
	source: Readable,
	keys: MediaDecryptionKeyInfo,
	options: VerifiedMediaOptions
): PassThrough {
	const {
		startByte = 0,
		endByte,
		maxBytes = MAX_VERIFIED_MEDIA_STORAGE_BYTES,
		timeoutMs = DEFAULT_VERIFIED_MEDIA_TIMEOUT_MS
	} = options
	if (!keys.macKey) throw new MediaIntegrityError('Media MAC key is required')
	if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_VERIFIED_MEDIA_STORAGE_BYTES) {
		throw new RangeError('Invalid verified media storage limit')
	}

	if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > DEFAULT_VERIFIED_MEDIA_TIMEOUT_MS) {
		throw new RangeError('Invalid verified media timeout')
	}

	if (
		!Number.isSafeInteger(startByte) ||
		startByte < 0 ||
		(endByte !== undefined && (!Number.isSafeInteger(endByte) || endByte < startByte))
	) {
		throw new RangeError('Invalid media byte range')
	}

	const iv = Buffer.from(keys.iv)
	const cipherKey = Buffer.from(keys.cipherKey)
	if (cipherKey.length !== 32) throw new MediaIntegrityError('Invalid media cipher key')
	const verifier = new MediaCiphertextVerifier(iv, keys.macKey, options.fileEncSha256 ?? undefined)
	const plainHash = options.fileSha256 ? Buffer.from(options.fileSha256) : undefined
	if (plainHash && plainHash.length !== 32) throw new MediaIntegrityError('Invalid plaintext media hash length')

	const output = new PassThrough()
	const controller = new AbortController()
	const abort = (reason: Error) => {
		if (!controller.signal.aborted) controller.abort(reason)
		source.destroy(reason)
	}

	const onCallerAbort = () => abort(new Error('Media download aborted'))
	const onOutputClose = () => abort(new Error('Media download cancelled'))
	const timer = setTimeout(() => abort(new Error('Verified media download timed out')), timeoutMs)
	options.signal?.addEventListener('abort', onCallerAbort, { once: true })
	output.once('close', onOutputClose)
	// A source can fail while the private temporary directory is being created.
	let sourceError: Error | undefined
	const onSourceError = (error: Error) => {
		sourceError = error
	}

	source.on('error', onSourceError)
	if (options.signal?.aborted) onCallerAbort()

	void (async () => {
		let directory: string | undefined
		let reservation = 0
		let failure: unknown
		try {
			directory = await fs.mkdtemp(join(tmpdir(), 'baileys-verified-media-'))
			const path = join(directory, 'ciphertext')
			if (sourceError) throw sourceError
			if (controller.signal.aborted) throw controller.signal.reason
			const counter = new Transform({
				transform(chunk: Buffer, _encoding, callback) {
					if (
						chunk.length > maxBytes - reservation ||
						chunk.length > MAX_VERIFIED_MEDIA_STORAGE_BYTES - reservedBytes
					) {
						callback(new Error('Verified media temporary storage limit exceeded'))
						return
					}

					reservation += chunk.length
					reservedBytes += chunk.length
					try {
						callback(null, verifier.update(chunk))
					} catch (error) {
						callback(error as Error)
					}
				},
				final(callback) {
					try {
						verifier.finish()
						callback()
					} catch (error) {
						callback(error as Error)
					}
				}
			})
			await pipeline(source, counter, createWriteStream(path, { flags: 'wx', mode: 0o600 }), {
				signal: controller.signal
			})

			// Verify padding and any supplied plaintext hash before releasing plaintext.
			const hash = Crypto.createHash('sha256')
			const sink = new Writable({
				write(chunk: Buffer, _encoding, callback) {
					hash.update(chunk)
					callback()
				}
			})
			try {
				await pipeline(createReadStream(path), Crypto.createDecipheriv('aes-256-cbc', cipherKey, iv), sink, {
					signal: controller.signal
				})
			} catch (error) {
				if (controller.signal.aborted) throw controller.signal.reason
				if ((error as NodeJS.ErrnoException).code?.startsWith('ERR_OSSL_')) {
					throw new MediaIntegrityError('Encrypted media decryption failed')
				}

				throw error
			}

			const digest = hash.digest()
			if (plainHash && !Crypto.timingSafeEqual(digest, plainHash))
				throw new MediaIntegrityError('Plaintext media hash mismatch')
			let offset = 0
			const range = new Transform({
				transform(chunk: Buffer, _encoding, callback) {
					const from = Math.max(0, startByte - offset)
					const to = endByte === undefined ? chunk.length : Math.max(0, Math.min(chunk.length, endByte - offset))
					offset += chunk.length
					callback(null, to > from ? chunk.subarray(from, to) : undefined)
				}
			})
			await pipeline(createReadStream(path), Crypto.createDecipheriv('aes-256-cbc', cipherKey, iv), range, output, {
				signal: controller.signal,
				end: false
			})
		} catch (error) {
			failure = controller.signal.aborted ? controller.signal.reason : error
		} finally {
			clearTimeout(timer)
			options.signal?.removeEventListener('abort', onCallerAbort)
			output.removeListener('close', onOutputClose)
			source.removeListener('error', onSourceError)
			let removed = true
			if (directory) {
				try {
					await fs.rm(directory, { recursive: true, force: true })
				} catch (error) {
					removed = false
					failure ??= error
				}
			}

			if (removed) reservedBytes -= reservation
			if (failure) output.destroy(failure as Error)
			else output.end()
		}
	})()

	return output
}

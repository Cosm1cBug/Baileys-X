import { createHash, createHmac, timingSafeEqual } from 'crypto'

const MAC_LENGTH = 10
const AES_BLOCK_LENGTH = 16

/** A complete encrypted media payload failed its integrity check. */
export class MediaIntegrityError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'MediaIntegrityError'
	}
}

/**
 * Incrementally authenticates ciphertext followed by the ten-byte WhatsApp media MAC.
 * update returns ciphertext only, retaining the final ten bytes until finish.
 * Returned bytes are NOT authenticated until finish succeeds; callers must not expose
 * decrypted data to consumers before that point.
 */
export class MediaCiphertextVerifier {
	private readonly mac
	private readonly encryptedHash
	private tail = Buffer.alloc(0)
	private ciphertextLength = 0
	private finished = false
	private readonly expectedEncryptedHash?: Buffer

	constructor(iv: Uint8Array, macKey: Uint8Array, expectedEncryptedHash?: Uint8Array) {
		if (iv.length !== AES_BLOCK_LENGTH || macKey.length !== 32) {
			throw new MediaIntegrityError('Invalid media integrity key or IV')
		}

		if (expectedEncryptedHash && expectedEncryptedHash.length !== 32) {
			throw new MediaIntegrityError('Invalid encrypted media hash length')
		}

		this.expectedEncryptedHash = expectedEncryptedHash ? Buffer.from(expectedEncryptedHash) : undefined
		this.mac = createHmac('sha256', macKey).update(iv)
		this.encryptedHash = this.expectedEncryptedHash ? createHash('sha256') : undefined
	}

	update(chunk: Uint8Array): Buffer {
		if (this.finished) throw new MediaIntegrityError('Media verifier is already finalized')
		this.encryptedHash?.update(chunk)
		const data = Buffer.concat([this.tail, chunk])
		const length = Math.max(0, data.length - MAC_LENGTH)
		const ciphertext = data.subarray(0, length)
		this.tail = Buffer.from(data.subarray(length))
		this.ciphertextLength += ciphertext.length
		this.mac.update(ciphertext)
		return ciphertext
	}

	finish(): void {
		if (this.finished) throw new MediaIntegrityError('Media verifier is already finalized')
		this.finished = true
		if (this.tail.length !== MAC_LENGTH || this.ciphertextLength === 0 || this.ciphertextLength % AES_BLOCK_LENGTH) {
			throw new MediaIntegrityError('Invalid encrypted media length')
		}

		const expectedMac = this.mac.digest().subarray(0, MAC_LENGTH)
		if (!timingSafeEqual(expectedMac, this.tail)) {
			throw new MediaIntegrityError('Encrypted media MAC mismatch')
		}

		if (this.expectedEncryptedHash && this.encryptedHash) {
			const expectedHash = Buffer.from(this.expectedEncryptedHash)
			if (!timingSafeEqual(this.encryptedHash.digest(), expectedHash)) {
				throw new MediaIntegrityError('Encrypted media hash mismatch')
			}
		}
	}
}

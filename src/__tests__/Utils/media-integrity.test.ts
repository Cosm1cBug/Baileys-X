import { createCipheriv, createHash, createHmac } from 'crypto'
import { MediaCiphertextVerifier, MediaIntegrityError } from '../../Utils/media-integrity'

const iv = Buffer.alloc(16, 1)
const cipherKey = Buffer.alloc(32, 2)
const macKey = Buffer.alloc(32, 3)
const cipher = createCipheriv('aes-256-cbc', cipherKey, iv)
const ciphertext = Buffer.concat([cipher.update(Buffer.from('test encrypted media')), cipher.final()])
const mac = createHmac('sha256', macKey).update(iv).update(ciphertext).digest().subarray(0, 10)
const payload = Buffer.concat([ciphertext, mac])
const hash = createHash('sha256').update(payload).digest()

describe('MediaCiphertextVerifier', () => {
	it.each([1, 2, 9, 10, 11, 16, 100])('handles chunks of size %i', size => {
		const verifier = new MediaCiphertextVerifier(iv, macKey, hash)
		const pieces: Buffer[] = []
		for (let offset = 0; offset < payload.length; offset += size) {
			pieces.push(verifier.update(payload.subarray(offset, offset + size)))
		}

		expect(() => verifier.finish()).not.toThrow()
		expect(Buffer.concat(pieces)).toEqual(ciphertext)
		expect(() => verifier.finish()).toThrow(MediaIntegrityError)
		expect(() => verifier.update(Buffer.alloc(0))).toThrow(MediaIntegrityError)
	})

	it.each([0, 15, payload.length - 1])('rejects tampering at offset %i', offset => {
		const altered = Buffer.from(payload)
		altered[offset] = altered[offset]! ^ 1
		const verifier = new MediaCiphertextVerifier(iv, macKey)
		verifier.update(altered)
		expect(() => verifier.finish()).toThrow('MAC mismatch')
	})

	it('rejects a wrong encrypted hash even when the MAC is valid', () => {
		const verifier = new MediaCiphertextVerifier(iv, macKey, Buffer.alloc(32))
		verifier.update(payload)
		expect(() => verifier.finish()).toThrow('hash mismatch')
	})

	it.each([Buffer.alloc(0), payload.subarray(0, 10), payload.subarray(0, payload.length - 1)])(
		'rejects malformed or truncated payloads',
		data => {
			const verifier = new MediaCiphertextVerifier(iv, macKey)
			verifier.update(data)
			expect(() => verifier.finish()).toThrow(MediaIntegrityError)
		}
	)

	it('rejects invalid key, IV, and expected hash lengths', () => {
		expect(() => new MediaCiphertextVerifier(Buffer.alloc(0), macKey)).toThrow(MediaIntegrityError)
		expect(() => new MediaCiphertextVerifier(iv, Buffer.alloc(0))).toThrow(MediaIntegrityError)
		expect(() => new MediaCiphertextVerifier(iv, macKey, Buffer.alloc(1))).toThrow(MediaIntegrityError)
	})
})

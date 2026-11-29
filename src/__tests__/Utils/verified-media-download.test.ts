import { createCipheriv, createHash, createHmac, randomBytes } from 'crypto'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PassThrough, Readable } from 'stream'
import { toBuffer } from '../../Utils/messages-media'
import { verifiedMediaDownload } from '../../Utils/verified-media-download'

const iv = Buffer.alloc(16, 1)
const cipherKey = Buffer.alloc(32, 2)
const macKey = Buffer.alloc(32, 3)
const keys = { iv, cipherKey, macKey }

function encrypt(plain: Buffer) {
	const cipher = createCipheriv('aes-256-cbc', cipherKey, iv)
	const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()])
	const mac = createHmac('sha256', macKey).update(iv).update(ciphertext).digest().subarray(0, 10)
	const payload = Buffer.concat([ciphertext, mac])
	return {
		payload,
		fileSha256: createHash('sha256').update(plain).digest(),
		fileEncSha256: createHash('sha256').update(payload).digest()
	}
}

describe('verified media downloads', () => {
	let root: string
	let previousTemp: string | undefined

	beforeEach(async () => {
		root = await fs.mkdtemp(join(tmpdir(), 'verified-media-test-'))
		previousTemp = process.env.TMPDIR
		process.env.TMPDIR = root
	})

	afterEach(async () => {
		if (previousTemp === undefined) delete process.env.TMPDIR
		else process.env.TMPDIR = previousTemp
		// Cancellation closes the public stream before asynchronous file cleanup completes.
		for (let i = 0; i < 100 && (await fs.readdir(root)).length; i++) {
			await new Promise(resolve => setTimeout(resolve, 10))
		}

		expect(await fs.readdir(root)).toEqual([])
		await fs.rm(root, { recursive: true, force: true })
	})

	it('verifies large media and the full object before returning a range', async () => {
		const plain = randomBytes(2 * 1024 * 1024)
		const data = encrypt(plain)
		const stream = verifiedMediaDownload(Readable.from([data.payload]), keys, {
			...data,
			startByte: 13,
			endByte: 100_000
		})
		expect(await toBuffer(stream)).toEqual(plain.subarray(13, 100_000))
	})

	it('does not release plaintext before verification succeeds', async () => {
		const data = encrypt(Buffer.from('secret content'))
		const source = new PassThrough()
		const stream = verifiedMediaDownload(source, keys, data)
		source.write(data.payload.subarray(0, data.payload.length - 1))
		await new Promise(resolve => setTimeout(resolve, 25))
		expect(stream.readableLength).toBe(0)
		source.end(data.payload.subarray(data.payload.length - 1))
		expect(await toBuffer(stream)).toEqual(Buffer.from('secret content'))
	})

	it.each(['ciphertext', 'mac', 'encrypted hash', 'plaintext hash', 'truncated'])(
		'rejects %s corruption without plaintext',
		async corruption => {
			const data = encrypt(Buffer.from('secret content'))
			if (corruption === 'ciphertext') data.payload[0] = data.payload[0]! ^ 1
			if (corruption === 'mac') data.payload[data.payload.length - 1] = data.payload[data.payload.length - 1]! ^ 1
			if (corruption === 'encrypted hash') data.fileEncSha256[0] = data.fileEncSha256[0]! ^ 1
			if (corruption === 'plaintext hash') data.fileSha256[0] = data.fileSha256[0]! ^ 1
			if (corruption === 'truncated') data.payload = data.payload.subarray(0, data.payload.length - 1)
			const stream = verifiedMediaDownload(Readable.from([data.payload]), keys, data)
			const chunks: Buffer[] = []
			stream.on('data', chunk => chunks.push(chunk))
			await expect(toBuffer(stream)).rejects.toThrow()
			expect(chunks).toEqual([])
		}
	)

	it('fails explicitly when temporary storage is exhausted', async () => {
		const data = encrypt(Buffer.alloc(4096))
		await expect(
			toBuffer(verifiedMediaDownload(Readable.from([data.payload]), keys, { maxBytes: 100 }))
		).rejects.toThrow('storage limit')
	})

	it('propagates interrupted downloads', async () => {
		const source = new PassThrough()
		const stream = verifiedMediaDownload(source, keys, {})
		const consumption = toBuffer(stream)
		source.write(Buffer.alloc(32))
		source.destroy(new Error('connection interrupted'))
		await expect(consumption).rejects.toThrow('connection interrupted')
	})

	it('cleans up when the caller aborts', async () => {
		const source = new PassThrough()
		const controller = new AbortController()
		const stream = verifiedMediaDownload(source, keys, { signal: controller.signal })
		const consumption = toBuffer(stream)
		source.write(Buffer.alloc(32))
		controller.abort()
		await expect(consumption).rejects.toThrow('aborted')
		expect(source.destroyed).toBe(true)
	})

	it('cleans up when the consumer cancels', async () => {
		const source = new PassThrough()
		const stream = verifiedMediaDownload(source, keys, {})
		source.write(Buffer.alloc(32))
		stream.destroy()
		await new Promise(resolve => setImmediate(resolve))
		expect(source.destroyed).toBe(true)
	})

	it('cleans up when the consumer cancels during verified delivery', async () => {
		const data = encrypt(randomBytes(2 * 1024 * 1024))
		const stream = verifiedMediaDownload(Readable.from([data.payload]), keys, data)
		await new Promise<void>((resolve, reject) => {
			stream.once('readable', () => resolve())
			stream.once('error', reject)
		})
		stream.destroy()
	})

	it('times out a stalled download', async () => {
		const source = new PassThrough()
		const stream = verifiedMediaDownload(source, keys, { timeoutMs: 30 })
		await expect(toBuffer(stream)).rejects.toThrow('timed out')
		expect(source.destroyed).toBe(true)
	})
})

import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

class FakeChild extends EventEmitter {
	stdout = new PassThrough({ highWaterMark: 4096 })
	stderr = new PassThrough()
	exitCode: number | null = null
	signalCode: string | null = null
	kill = jest.fn((signal: string) => {
		this.signalCode = signal
		this.stdout.destroy()
		this.stderr.end()
		this.emit('close', null)
		return true
	})
	finish(code: number) {
		this.exitCode = code
		this.stdout.end()
		this.stderr.end()
		this.emit('close', code)
	}
}
const children: FakeChild[] = []
const spawn = jest.fn(() => {
	const child = new FakeChild()
	children.push(child)
	return child
})
const encodeFloat = jest.fn<(samples: Float32Array) => Uint8Array>(() => new Uint8Array([7]))
const free = jest.fn()
const createEncoder = jest.fn(async () => ({ encodeFloat, free }))
const opusGlobalCreate = jest.fn(async () => {})
const { MlowWasmRtpSender } = await import('../../VoIP/lib/media/mlowWasmRtp')

const runtime = { spawn, createEncoder, opusGlobalCreate } as never
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

describe('MLow streaming sender', () => {
	beforeEach(() => {
		children.length = 0
		jest.clearAllMocks()
	})

	it('starts before the source ends, splits frames, and stops the child', async () => {
		const packets: Uint8Array[] = []
		const sender = new MlowWasmRtpSender(
			{
				source: 'lavfi:sine',
				onPacket: p => {
					packets.push(p.packet)
				}
			},
			runtime
		)
		const start = sender.start()
		void start.catch(() => {})
		await tick()
		const child = children[0]!
		child.stdout.write(Buffer.alloc(1900))
		child.stdout.write(Buffer.alloc(1940))
		await start
		expect(packets).toHaveLength(1)
		expect(encodeFloat).toHaveBeenCalledTimes(1)
		sender.stop()
		await tick()
		expect(child.kill).toHaveBeenCalledWith('SIGTERM')
		expect(free).toHaveBeenCalledTimes(1)
	})

	it('paces buffered PCM and stops without sending queued frames', async () => {
		const packets: Uint8Array[] = []
		const sender = new MlowWasmRtpSender(
			{
				source: 'file',
				onPacket: p => {
					packets.push(p.packet)
				}
			},
			runtime
		)
		const start = sender.start()
		void start.catch(() => {})
		await tick()
		children[0]!.stdout.write(Buffer.alloc(3840 * 3))
		await start
		expect(packets).toHaveLength(1)
		sender.stop()
		await new Promise(resolve => setTimeout(resolve, 80))
		expect(packets).toHaveLength(1)
	})

	it('cancels startup when the downstream packet callback never resolves', async () => {
		const sender = new MlowWasmRtpSender({ source: 'file', onPacket: () => new Promise<void>(() => {}) }, runtime)
		const start = sender.start()
		const rejection = expect(start).rejects.toThrow('MLow sender stopped')
		await tick()
		children[0]!.stdout.write(Buffer.alloc(3840))
		await tick()
		sender.stop()
		await rejection
		await tick()
		expect(free).toHaveBeenCalledTimes(1)
	})

	it('escalates to SIGKILL if the decoder ignores SIGTERM', async () => {
		const sender = new MlowWasmRtpSender({ source: 'file', onPacket: () => {} }, runtime)
		const start = sender.start()
		void start.catch(() => {})
		await tick()
		const child = children[0]!
		child.kill.mockImplementation(signal => {
			if (signal === 'SIGKILL') {
				child.signalCode = signal
				child.stderr.end()
				child.emit('close', null)
			}

			return true
		})
		child.stdout.write(Buffer.alloc(3840))
		await start
		sender.stop()
		await new Promise(resolve => setTimeout(resolve, 1100))
		expect(child.kill).toHaveBeenCalledWith('SIGTERM')
		expect(child.kill).toHaveBeenCalledWith('SIGKILL')
	})

	it('rejects startup when the decoder fails before its first frame', async () => {
		const sender = new MlowWasmRtpSender({ source: 'bad', onPacket: () => {} }, runtime)
		const start = sender.start()
		void start.catch(() => {})
		await tick()
		children[0]!.stderr.write('bad input')
		children[0]!.finish(1)
		await expect(start).rejects.toThrow('ffmpeg exit 1: bad input')
		await tick()
		expect(free).toHaveBeenCalledTimes(1)
	})

	it('pads a short final frame and repeats a finite source without caching it', async () => {
		const packets: Uint8Array[] = []
		const sender = new MlowWasmRtpSender(
			{
				source: 'file',
				onPacket: p => {
					packets.push(p.packet)
				}
			},
			runtime
		)
		const start = sender.start()
		void start.catch(() => {})
		await tick()
		children[0]!.stdout.write(Buffer.alloc(4))
		children[0]!.finish(0)
		await start
		expect(packets).toHaveLength(1)
		expect(encodeFloat.mock.calls[0]?.[0]).toHaveLength(960)
		await new Promise(resolve => setTimeout(resolve, 100))
		expect(children).toHaveLength(2)
		sender.stop()
		await tick()
	})

	it('reports decoder failure after startup instead of silently stopping', async () => {
		const onError = jest.fn()
		const sender = new MlowWasmRtpSender({ source: 'bad', onPacket: () => {}, onError }, runtime)
		const start = sender.start()
		void start.catch(() => {})
		await tick()
		children[0]!.stdout.write(Buffer.alloc(3840))
		await start
		children[0]!.finish(1)
		await tick()
		expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('ffmpeg exit 1') }))
	})
})

describe('MLow sender startup cancellation', () => {
	it('does not spawn a decoder when stopped while codec initialization is pending', async () => {
		let finish!: () => void
		const init = jest.fn(
			() =>
				new Promise<void>(resolve => {
					finish = resolve
				})
		)
		const startSpawn = jest.fn()
		const sender = new MlowWasmRtpSender({ source: 'file', onPacket: () => {} }, {
			spawn: startSpawn,
			opusGlobalCreate: init,
			createEncoder
		} as never)
		const start = sender.start()
		const rejection = expect(start).rejects.toThrow('MLow sender stopped')
		sender.stop()
		finish()
		await rejection
		expect(startSpawn).not.toHaveBeenCalled()
	})
})

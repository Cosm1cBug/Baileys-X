import { jest } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { FfmpegOpusRtpReceiver } from '../../VoIP/lib/media/ffmpegRtp'

class FakeChild extends EventEmitter {
	stdout = new PassThrough()
	stderr = new PassThrough()
	exitCode: number | null = null
	signalCode: string | null = null
	kill = jest.fn((signal: string) => {
		this.signalCode = signal
		this.emit('close', null, signal)
		return true
	})
}

it('shares an in-flight startup with concurrent callers', async () => {
	const child = new FakeChild()
	const spawn = jest.fn(() => {
		setImmediate(() => child.emit('spawn'))
		return child
	})
	const receiver = new FfmpegOpusRtpReceiver({}, spawn as never)
	const first = receiver.start()
	const second = receiver.start()
	expect(second).toBe(first)
	await first
	expect(spawn).toHaveBeenCalledTimes(1)
	receiver.stop()
})

it('does not spawn a receiver if stopped during port reservation', async () => {
	const spawn = jest.fn()
	const receiver = new FfmpegOpusRtpReceiver({}, spawn as never)
	const start = receiver.start()
	const rejection = expect(start).rejects.toThrow('stopped during startup')
	receiver.stop()
	await rejection
	expect(spawn).not.toHaveBeenCalled()
})

it('cancels a receiver while waiting for the spawn event', async () => {
	const child = new FakeChild()
	let spawned!: () => void
	const spawnCalled = new Promise<void>(resolve => {
		spawned = resolve
	})
	const spawn = jest.fn(() => {
		spawned()
		return child
	})
	const receiver = new FfmpegOpusRtpReceiver({}, spawn as never)
	const start = receiver.start()
	const rejection = expect(start).rejects.toThrow('stopped during startup')
	await spawnCalled
	receiver.stop()
	await rejection
	expect(child.kill).toHaveBeenCalledWith('SIGTERM')
})

it('reports spawn errors and removes its temporary SDP', async () => {
	let sdp = ''
	const error = new Error('decoder unavailable')
	const onError = jest.fn()
	const child = new FakeChild()
	const spawn = jest.fn((_path: string, args: string[]) => {
		sdp = args[args.indexOf('-i') + 1]!
		setImmediate(() => {
			child.emit('error', error)
			child.emit('close', -1, null)
		})
		return child
	})
	const receiver = new FfmpegOpusRtpReceiver({ onError }, spawn as never)
	await expect(receiver.start()).rejects.toThrow('decoder unavailable')
	expect(onError).toHaveBeenCalledWith(error)
	expect(existsSync(sdp)).toBe(false)
})

it('reports an unexpected receiver exit and does not report deliberate stop', async () => {
	const children: FakeChild[] = []
	const onError = jest.fn()
	const spawn = jest.fn(() => {
		const child = new FakeChild()
		children.push(child)
		setImmediate(() => child.emit('spawn'))
		return child
	})
	const receiver = new FfmpegOpusRtpReceiver({ onError }, spawn as never)
	await receiver.start()
	children[0]!.emit('close', 1, null)
	expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'VoIP receiver exited (1)' }))
	receiver.stop()
	await receiver.start()
	receiver.stop()
	expect(children[1]!.kill).toHaveBeenCalledWith('SIGTERM')
	expect(onError).toHaveBeenCalledTimes(1)
})

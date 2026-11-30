import { jest } from '@jest/globals'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const receiverStart = jest.fn<() => Promise<void>>()
const receiverStop = jest.fn()
const senderStart = jest.fn<() => Promise<void>>()
const senderStop = jest.fn()
let reportSenderError: ((error: Error) => void) | undefined

jest.unstable_mockModule('../../VoIP/lib/media/ffmpegRtp', () => ({
	FfmpegOpusRtpReceiver: class {
		start = receiverStart
		stop = receiverStop
	}
}))
jest.unstable_mockModule('../../VoIP/lib/media/mlowWasmRtp', () => ({
	MLOW_WASM_RTP_TIMESTAMP_STEP_48K: 2880,
	MlowWasmRtpSender: class {
		start = senderStart
		stop = senderStop
		constructor(options: { onError?: (error: Error) => void }) {
			reportSenderError = options.onError
		}
	}
}))
jest.unstable_mockModule('../../VoIP/lib/media/rtpEngine', () => ({
	RtpSendEngine: class {
		packetizeRtcpSdes() {
			return null
		}
		packetize() {
			return new Uint8Array()
		}
		packetizeWarpTransportFeedback() {
			return new Uint8Array()
		}
	},
	RtpRecvEngine: class {}
}))
jest.unstable_mockModule('../../VoIP/lib/app/trace', () => ({
	traceAudioPcm: jest.fn(),
	traceMediaPacket: jest.fn(),
	traceRelayPacket: jest.fn()
}))

const { MediaPipeline } = await import('../../VoIP/lib/media/mediaPipeline')

const makePipeline = () =>
	new MediaPipeline({
		source: 'unused',
		targets: [{ ip: '127.0.0.1', port: 1 }],
		uplink: {} as never,
		senderSsrc: 1,
		send: () => {},
		trace: false
	})

describe('media pipeline lifecycle', () => {
	const oldReplay = process.env.CALL_REPLAY_OPUS_PATH
	let dir: string

	beforeEach(() => {
		jest.useFakeTimers()
		jest.clearAllMocks()
		receiverStart.mockResolvedValue(undefined)
		senderStart.mockResolvedValue(undefined)
		delete process.env.CALL_REPLAY_OPUS_PATH
		dir = mkdtempSync(join(tmpdir(), 'voip-replay-test-'))
	})

	afterEach(() => {
		if (oldReplay === undefined) delete process.env.CALL_REPLAY_OPUS_PATH
		else process.env.CALL_REPLAY_OPUS_PATH = oldReplay
		rmSync(dir, { recursive: true, force: true })
		jest.useRealTimers()
	})

	it('shares an in-flight startup with concurrent callers', async () => {
		let finish!: () => void
		receiverStart.mockImplementation(
			() =>
				new Promise(resolve => {
					finish = resolve
				})
		)
		const pipeline = makePipeline()
		const first = pipeline.start()
		const second = pipeline.start()
		expect(second).toBe(first)
		finish()
		await Promise.all([first, second])
		expect(receiverStart).toHaveBeenCalledTimes(1)
		pipeline.stop()
	})

	it('stops a receiver that finishes starting after the pipeline was stopped', async () => {
		let finish!: () => void
		receiverStart.mockImplementation(
			() =>
				new Promise(resolve => {
					finish = resolve
				})
		)
		const pipeline = makePipeline()
		const start = pipeline.start()
		pipeline.stop()
		finish()
		await expect(start).rejects.toThrow('stopped during startup')
		expect(receiverStop).toHaveBeenCalledTimes(2)
		expect(senderStart).not.toHaveBeenCalled()
	})

	it('exposes an asynchronous sender failure in pipeline stats', async () => {
		const pipeline = makePipeline()
		await pipeline.start()
		reportSenderError?.(new Error('decoder failed'))
		expect(pipeline.getStats().audioSendError).toBe('decoder failed')
		pipeline.stop()
	})

	it('rejects malformed replay frames explicitly', async () => {
		const path = join(dir, 'malformed.jsonl')
		writeFileSync(path, '{"hex":"nope"}\n')
		process.env.CALL_REPLAY_OPUS_PATH = path
		const pipeline = makePipeline()
		await expect(pipeline.start()).rejects.toThrow('Invalid VoIP replay frame')
		expect(receiverStop).toHaveBeenCalledTimes(1)
	})

	it('rejects replay files with too many frames', async () => {
		const path = join(dir, 'too-many.jsonl')
		writeFileSync(path, '{"hex":"aa"}\n'.repeat(10001))
		process.env.CALL_REPLAY_OPUS_PATH = path
		const pipeline = makePipeline()
		await expect(pipeline.start()).rejects.toThrow('10000 frame limit')
		expect(receiverStop).toHaveBeenCalledTimes(1)
	})

	it('rejects oversized replay input and cleans up the receiver', async () => {
		const path = join(dir, 'oversized.jsonl')
		writeFileSync(path, Buffer.alloc(8 * 1024 * 1024 + 1))
		process.env.CALL_REPLAY_OPUS_PATH = path
		const pipeline = makePipeline()
		await expect(pipeline.start()).rejects.toThrow('VoIP replay file exceeds 8 MiB limit')
		expect(receiverStop).toHaveBeenCalledTimes(1)
		expect(senderStart).not.toHaveBeenCalled()
	})

	it('clears the replay timer on stop', async () => {
		const path = join(dir, 'replay.jsonl')
		writeFileSync(path, '{"hex":"aa"}\n')
		process.env.CALL_REPLAY_OPUS_PATH = path
		const pipeline = makePipeline()
		await pipeline.start()
		expect(jest.getTimerCount()).toBeGreaterThan(0)
		pipeline.stop()
		expect(jest.getTimerCount()).toBe(0)
	})
})

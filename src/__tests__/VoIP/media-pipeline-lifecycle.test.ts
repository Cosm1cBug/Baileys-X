import { jest } from '@jest/globals'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const receiverStart = jest.fn<() => Promise<void>>()
const receiverStop = jest.fn()
const senderStart = jest.fn<() => Promise<void>>()
const senderStop = jest.fn()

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

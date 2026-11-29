import { jest } from '@jest/globals'
import type { SrtpContext } from '../../VoIP/lib/crypto/srtp'

let emitPacket: ((packet: { kind: 'rtp' | 'rtcp'; packet: Uint8Array }) => Promise<void>) | undefined
jest.unstable_mockModule('../../VoIP/lib/app/trace', () => ({
	traceAudioPcm: () => undefined,
	traceMediaPacket: () => undefined,
	traceRelayPacket: () => undefined
}))
jest.unstable_mockModule('../../VoIP/lib/media/mlowWasmRtp', () => ({
	MLOW_WASM_RTP_TIMESTAMP_STEP_48K: 2880,
	MlowWasmRtpSender: class {
		constructor(options: { onPacket: typeof emitPacket }) {
			emitPacket = options.onPacket
		}
		async start() {}
		stop() {}
	}
}))
jest.unstable_mockModule('../../VoIP/lib/media/ffmpegRtp', () => ({
	FfmpegOpusRtpReceiver: class {
		async start() {}
		stop() {}
	}
}))
jest.unstable_mockModule('../../VoIP/lib/media/rtpEngine', () => ({
	RtpSendEngine: class {
		packetize() {
			return new Uint8Array(12)
		}
		packetizeRtcpSdes() {
			return new Uint8Array(0)
		}
		packetizeWarpTransportFeedback() {
			return new Uint8Array(0)
		}
		packetizeWarpStreamHello() {
			return new Uint8Array(0)
		}
		packetizeWarpApplicationFeedback() {
			return new Uint8Array(0)
		}
	},
	RtpRecvEngine: class {}
}))
const { MediaPipeline } = await import('../../VoIP/lib/media/mediaPipeline')

beforeEach(() => {
	jest.useFakeTimers()
	emitPacket = undefined
})
afterEach(() => {
	jest.useRealTimers()
})

it('reports queue pressure without dropping frames', async () => {
	const pipeline = new MediaPipeline({
		source: 'fixture',
		targets: [{ ip: '127.0.0.1', port: 1 }],
		uplink: {} as SrtpContext,
		senderSsrc: 1,
		send: () => undefined,
		trace: false
	})
	await pipeline.start()
	if (!emitPacket) throw new Error('Sender was not constructed')
	const frame = Uint8Array.from([0x80, 120, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 42])
	await emitPacket({ kind: 'rtp', packet: frame })
	for (let i = 0; i < MediaPipeline.PACE_MAX_QUEUE_FRAMES; i++) {
		await emitPacket({ kind: 'rtp', packet: frame })
	}

	const waiting = emitPacket({ kind: 'rtp', packet: frame })
	expect(pipeline.getStats()).toMatchObject({
		audioQueueDepthFrames: 50,
		audioQueueHighWaterFrames: 50,
		audioQueueBackpressureEvents: 1,
		audioFramesDropped: 0
	})
	await jest.advanceTimersByTimeAsync(60)
	await waiting
	expect(pipeline.getStats()).toMatchObject({ audioQueueDepthFrames: 50, audioFramesDropped: 0 })
	pipeline.stop()
	expect(pipeline.getStats()).toMatchObject({
		audioQueueDepthFrames: 0,
		audioQueueHighWaterFrames: 50,
		audioQueueBackpressureEvents: 1,
		audioFramesDropped: 0
	})
})

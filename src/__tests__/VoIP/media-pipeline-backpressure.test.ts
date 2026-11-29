import { jest } from '@jest/globals'

let emit: ((p: { kind: 'rtp'; packet: Uint8Array }) => Promise<void>) | undefined
const sent: number[] = []
jest.unstable_mockModule('../../VoIP/lib/app/trace', () => ({
	traceAudioPcm: jest.fn(),
	traceMediaPacket: jest.fn(),
	traceRelayPacket: jest.fn()
}))
jest.unstable_mockModule('../../VoIP/lib/media/mlowWasmRtp', () => ({
	MLOW_WASM_RTP_TIMESTAMP_STEP_48K: 2880,
	MlowWasmRtpSender: class {
		constructor(options: { onPacket: typeof emit }) {
			emit = options.onPacket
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
		packetize(frame: Uint8Array) {
			sent.push(frame[0]!)
			return new Uint8Array(12)
		}
		packetizeRtcpSdes() {
			return null
		}
		packetizeWarpTransportFeedback() {
			return new Uint8Array()
		}
		packetizeWarpStreamHello() {
			return new Uint8Array()
		}
		packetizeWarpApplicationFeedback() {
			return new Uint8Array()
		}
	},
	RtpRecvEngine: class {}
}))
const { MediaPipeline } = await import('../../VoIP/lib/media/mediaPipeline')
const packet = (value: number) => ({
	kind: 'rtp' as const,
	packet: Uint8Array.from([0x80, 120, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, value])
})

beforeEach(() => {
	jest.useFakeTimers()
	emit = undefined
	sent.length = 0
})
afterEach(() => {
	jest.useRealTimers()
})

it('backpressures a full queue, retains frame order and unblocks as the pacer drains', async () => {
	const pipeline = new MediaPipeline({
		source: 'fake',
		targets: [{ ip: '127.0.0.1', port: 1 }],
		uplink: {} as never,
		senderSsrc: 1,
		send: () => {},
		trace: false
	})
	await pipeline.start()
	if (!emit) throw new Error('no sender')
	for (let i = 0; i <= MediaPipeline.PACE_MAX_QUEUE_FRAMES; i++) await emit(packet(i))
	let accepted = false
	const waiting = emit(packet(51)).then(() => {
		accepted = true
	})
	await Promise.resolve()
	expect(accepted).toBe(false)
	expect(sent).toEqual([0])
	await jest.advanceTimersByTimeAsync(60)
	await waiting
	expect(accepted).toBe(true)
	expect(sent).toEqual([0, 1])
	pipeline.stop()
})

it('rejects a blocked producer on stop instead of leaving it pending', async () => {
	const pipeline = new MediaPipeline({
		source: 'fake',
		targets: [{ ip: '127.0.0.1', port: 1 }],
		uplink: {} as never,
		senderSsrc: 1,
		send: () => {},
		trace: false
	})
	await pipeline.start()
	if (!emit) throw new Error('no sender')
	for (let i = 0; i <= MediaPipeline.PACE_MAX_QUEUE_FRAMES; i++) await emit(packet(i))
	const waiting = emit(packet(51))
	const rejection = expect(waiting).rejects.toThrow('stopped while waiting')
	pipeline.stop()
	await rejection
})

it('surfaces an asynchronous transport failure', async () => {
	const pipeline = new MediaPipeline({
		source: 'fake',
		targets: [{ ip: '127.0.0.1', port: 1 }],
		uplink: {} as never,
		senderSsrc: 1,
		send: () => Promise.reject(new Error('send failed')),
		trace: false
	})
	await pipeline.start()
	if (!emit) throw new Error('no sender')
	await emit(packet(1))
	await Promise.resolve()
	expect(pipeline.getStats().audioSendError).toBe('send failed')
	pipeline.stop()
})

it('rejects oversized frames before queueing', async () => {
	const pipeline = new MediaPipeline({
		source: 'fake',
		targets: [{ ip: '127.0.0.1', port: 1 }],
		uplink: {} as never,
		senderSsrc: 1,
		send: () => {},
		trace: false
	})
	await pipeline.start()
	if (!emit) throw new Error('no sender')
	const data = new Uint8Array(12 + MediaPipeline.PACE_MAX_FRAME_BYTES + 1)
	data[0] = 0x80
	await expect(emit({ kind: 'rtp', packet: data })).rejects.toThrow('size limits')
	pipeline.stop()
})

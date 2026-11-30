import { jest } from '@jest/globals'

const stop = jest.fn()
let current = {
	rtpSent: 0,
	rtpReceived: 0,
	rtcpSent: 0,
	rtcpReceived: 0,
	octetsSent: 0,
	octetsReceived: 0,
	audioFramesDropped: 0,
	audioQueueDepthFrames: 2,
	audioQueueHighWaterFrames: 5,
	audioQueueBackpressureEvents: 3
}
const pipeline = { getStats: () => current, stop }
jest.unstable_mockModule('../../VoIP/lib/app/trace', () => ({
	serializeValue: jest.fn(),
	trace: jest.fn(),
	traceMarker: jest.fn(),
	traceFlush: jest.fn(),
	traceStanza: jest.fn(),
	traceCallEvent: jest.fn(),
	traceCallInfoSnapshot: jest.fn(),
	traceAbProp: jest.fn(),
	traceVoipSetting: jest.fn(),
	traceLogLine: jest.fn(),
	traceAudioPcm: jest.fn(),
	traceMediaPacket: jest.fn(),
	traceRelayPacket: jest.fn(),
	wrapCallbacks: jest.fn()
}))
jest.unstable_mockModule('../../VoIP/lib/engine/relay-setup', () => ({
	applyTransport: (ctx: {
		mediaPipeline: typeof pipeline | null
		onMediaPipelineCreated: (p: typeof pipeline) => void
	}) => {
		ctx.mediaPipeline = pipeline
		ctx.onMediaPipelineCreated(pipeline)
	},
	disposeControllers: () => {}
}))
const { WhatsAppVoipNode } = await import('../../VoIP/lib/engine/node')

it('retains queue pressure totals and high-water marks across media resets', () => {
	const node = new WhatsAppVoipNode({ enableLogs: false })
	const ack = { payload: Buffer.from('<ack/>').toString('base64') }
	node.handleSignalingAck(ack)
	expect(node.getMediaStats()).toMatchObject({
		audioQueueDepthFrames: 2,
		audioQueueHighWaterFrames: 5,
		audioQueueBackpressureEvents: 3
	})
	node.resetMedia()
	expect(stop).toHaveBeenCalledTimes(1)
	expect(node.getMediaStats()).toMatchObject({
		audioQueueDepthFrames: 0,
		audioQueueHighWaterFrames: 5,
		audioQueueBackpressureEvents: 3
	})
	current = { ...current, audioQueueDepthFrames: 1, audioQueueHighWaterFrames: 2, audioQueueBackpressureEvents: 4 }
	node.handleSignalingAck(ack)
	expect(node.getMediaStats()).toMatchObject({
		audioQueueDepthFrames: 1,
		audioQueueHighWaterFrames: 5,
		audioQueueBackpressureEvents: 7
	})
	node.resetMedia()
})

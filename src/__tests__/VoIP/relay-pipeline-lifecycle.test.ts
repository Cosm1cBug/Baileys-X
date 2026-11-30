import { jest } from '@jest/globals'

const start = jest.fn<() => Promise<void>>()
const stop = jest.fn()
jest.unstable_mockModule('../../VoIP/lib/media/mediaPipeline', () => ({
	MediaPipeline: class {
		start = start
		stop = stop
	}
}))
const { startPipeline } = await import('../../VoIP/lib/engine/relay-setup')

const makeContext = (isMediaCurrent: () => boolean) => ({
	mediaPipeline: null,
	uplinkSrtp: {},
	downlinkSrtp: {},
	engineSendCallback: jest.fn(),
	config: { audioSource: 'fake' },
	senderSsrc: 1,
	e2eExpectedPeerSsrcs: [],
	rtpStats: { sent: 0 },
	callbacks: {},
	isMediaCurrent,
	onMediaPipelineCreated: jest.fn(),
	onMediaPipelineFailed: jest.fn(),
	log: jest.fn()
})
const controller = { id: 'fake', ip: '127.0.0.1', port: 1 } as never

describe('relay media startup ownership', () => {
	beforeEach(() => jest.clearAllMocks())

	it('registers the pipeline before asynchronous startup and cleans up failed startup', async () => {
		let fail!: (error: Error) => void
		start.mockImplementation(
			() =>
				new Promise((_resolve, reject) => {
					fail = reject
				})
		)
		const ctx = makeContext(() => true)
		const pending = startPipeline(ctx as never, controller)
		expect(ctx.onMediaPipelineCreated).toHaveBeenCalledWith(ctx.mediaPipeline)
		const failure = expect(pending).rejects.toThrow('failed')
		fail(new Error('failed'))
		await failure
		expect(stop).toHaveBeenCalledTimes(1)
		expect(ctx.onMediaPipelineFailed).toHaveBeenCalledTimes(1)
		expect(ctx.mediaPipeline).toBeNull()
	})

	it('does not start a pipeline from a replaced controller generation', async () => {
		const ctx = { ...makeContext(() => true), isRelayCurrent: () => false }
		await startPipeline(ctx as never, controller)
		expect(start).not.toHaveBeenCalled()
		expect(ctx.onMediaPipelineCreated).not.toHaveBeenCalled()
	})

	it('does not start a pipeline from a stale relay context', async () => {
		const ctx = makeContext(() => false)
		await startPipeline(ctx as never, controller)
		expect(start).not.toHaveBeenCalled()
		expect(ctx.onMediaPipelineCreated).not.toHaveBeenCalled()
	})
})

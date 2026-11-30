import { jest } from '@jest/globals'
import type { SocketConfig } from '../../Types'
import type { ILogger } from '../../Utils/logger'

const makeMessagesSocket = jest.fn()
const resumeDrain = jest.fn()
const isBackpressured = jest.fn<() => boolean>()
jest.unstable_mockModule('../../Socket/messages-send', () => ({ makeMessagesSocket }))
jest.unstable_mockModule('../../Utils/offline-node-processor', () => ({
	isOfflineNode: () => false,
	makeOfflineNodeProcessor: () => ({
		enqueue: jest.fn(),
		resume: resumeDrain,
		isBackpressured,
		size: () => 4
	})
}))
const { makeMessagesRecvSocket } = await import('../../Socket/messages-recv')

const logger: ILogger = {
	level: 'silent',
	child: () => logger,
	trace: () => {},
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {}
}

it('reapplies backpressure before restarting the retained queue on an open connection', () => {
	let onConnection: ((update: { connection: string }) => void) | undefined
	const pause = jest.fn()
	const ws = { isOpen: true, on: jest.fn(), pause, resume: jest.fn() }
	makeMessagesSocket.mockReturnValue({
		ws,
		ev: {
			on: (event: string, listener: typeof onConnection) => {
				if (event === 'connection.update') onConnection = listener
			}
		},
		authState: { creds: {}, keys: {} },
		signalRepository: { lidMapping: { getLIDForPN: jest.fn() } },
		registerSocketEndHandler: jest.fn(),
		messageRetryManager: null
	})
	makeMessagesRecvSocket({ logger, maxMsgRetryCount: 5, shouldIgnoreJid: () => false } as unknown as SocketConfig)
	if (!onConnection) throw new Error('connection listener missing')
	isBackpressured.mockReturnValue(true)
	onConnection({ connection: 'open' })
	expect(pause).toHaveBeenCalledTimes(1)
	expect(resumeDrain).toHaveBeenCalledTimes(1)
	expect(pause.mock.invocationCallOrder[0]!).toBeLessThan(resumeDrain.mock.invocationCallOrder[0]!)
})

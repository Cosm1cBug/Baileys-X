import { jest } from '@jest/globals'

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
const { WhatsAppVoipNode } = await import('../../VoIP/lib/engine/node')

it('reports local video media as unavailable independently of signaling state', async () => {
	const node = new WhatsAppVoipNode({ enableLogs: false })
	expect(node.getVideoCapabilities()).toEqual({ send: false, receive: false })
	await node.initialize()
	node.startCall({ callId: 'fixture', peerJid: '1@lid', peerPn: '1@s.whatsapp.net', isVideo: true })
	expect(node.getVideoCapabilities()).toEqual({ send: false, receive: false })
	const capabilities = node.getVideoCapabilities()
	capabilities.send = true
	expect(node.getVideoCapabilities().send).toBe(false)
	node.destroy()
})

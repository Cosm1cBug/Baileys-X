import { jest } from '@jest/globals'
import { makeSession } from './session'

describe('test sessions', () => {
	it('isolates sessions created in the same millisecond, including cleanup', async () => {
		const clock = jest.spyOn(Date, 'now').mockReturnValue(123456)
		let first: Awaited<ReturnType<typeof makeSession>> | undefined
		let second: Awaited<ReturnType<typeof makeSession>> | undefined
		try {
			;[first, second] = await Promise.all([makeSession(), makeSession()])
			first.state.creds.me = { id: '111@s.whatsapp.net', name: 'First' }
			await first.saveCreds()
			await first.clear()
			// Removing one session must not remove the other's directory.
			await expect(second.saveCreds()).resolves.toBeUndefined()
			expect(second.state.creds.me).toBeUndefined()
		} finally {
			clock.mockRestore()
			await first?.clear()
			await second?.clear()
		}
	})
})

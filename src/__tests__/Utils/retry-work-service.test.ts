import { jest } from '@jest/globals'
import { type RetryWorkObservation, RetryWorkService } from '../../Utils/retry-work-service'
import type { RetryWorkStore, RetryWorkTransition } from '../../Utils/retry-work-state'

describe('retry work service', () => {
	it('awaits an asynchronous committed claim before reporting a permit', async () => {
		let complete!: (result: RetryWorkTransition) => void
		const claim = new Promise<RetryWorkTransition>(resolve => {
			complete = resolve
		})
		const events: RetryWorkObservation[] = []
		const store: RetryWorkStore = {
			acceptWork: async () => ({ status: 'accepted', count: 1 }),
			getWork: async () => undefined,
			nextActive: async () => undefined,
			transitionWork: async () => claim
		}
		const service = new RetryWorkService(store, {
			limit: 2,
			maxActive: 4,
			maxRetained: 100,
			observe: event => events.push(event)
		})
		let settled = false
		const result = service.claim('key', 'token', 'owner').then(value => {
			settled = true
			return value
		})
		await Promise.resolve()
		expect(settled).toBe(false)
		expect(events).toEqual([])
		complete({ state: { status: 'attempted', owner: 'owner' }, sendPermit: true })
		expect((await result).sendPermit).toBe(true)
		expect(events).toEqual([{ operation: 'claim', result: 'permitted' }])
	})

	it('propagates errors without granting permits and emits identifier-free observations', async () => {
		const failure = new Error('storage failed')
		const events: RetryWorkObservation[] = []
		const store: RetryWorkStore = {
			acceptWork: async () => {
				throw failure
			},
			getWork: () => undefined,
			nextActive: () => ({
				key: 'secret',
				token: 'secret',
				workRef: 'secret',
				state: { status: 'failed', owner: 'secret' }
			}),
			transitionWork: async () => {
				throw failure
			}
		}
		const service = new RetryWorkService(store, {
			limit: 2,
			maxActive: 4,
			maxRetained: 100,
			observe: event => events.push(event)
		})
		await expect(service.accept({ key: 'secret', token: 'secret', workRef: 'secret', initial: 0 })).rejects.toBe(
			failure
		)
		await expect(service.claim('secret', 'secret', 'secret')).rejects.toBe(failure)
		await expect(service.inspectNext()).rejects.toThrow('Invalid active retry work')
		expect(events).toEqual([
			{ operation: 'error', during: 'accept' },
			{ operation: 'error', during: 'claim' },
			{ operation: 'error', during: 'inspect' }
		])
	})

	it('copies and validates capacity configuration', async () => {
		const acceptWork = jest.fn(() => ({ status: 'accepted' as const, count: 1 }))
		const store: RetryWorkStore = {
			acceptWork,
			getWork: () => undefined,
			nextActive: () => undefined,
			transitionWork: () => {
				throw new Error('unused')
			}
		}
		const options = { limit: 2, maxActive: 3, maxRetained: 100 }
		const service = new RetryWorkService(store, options)
		options.limit = 100
		options.maxActive = 100
		await service.accept({ key: 'k', token: 't', workRef: 'r', initial: 0 })
		expect(acceptWork).toHaveBeenCalledWith('k', 2, 0, 't', 'r', 3, 100, 'identified')
		expect(() => new RetryWorkService(store, { limit: -1, maxActive: 1, maxRetained: 100 })).toThrow()
		expect(() => new RetryWorkService(store, { limit: 1, maxActive: 0, maxRetained: 100 })).toThrow()
	})
})

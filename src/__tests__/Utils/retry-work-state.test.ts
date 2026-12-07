import { type RetryWorkState, transitionRetryWork } from '../../Utils/retry-work-state'

const pending: RetryWorkState = { status: 'pending' }

describe('retry work transition contract', () => {
	it('grants a send permit only for the first claim, never for a replay', () => {
		const first = transitionRetryWork(pending, { type: 'claim', owner: 'worker-a' })
		expect(first).toEqual({ state: { status: 'attempted', owner: 'worker-a' }, sendPermit: true })
		expect(transitionRetryWork(first.state, { type: 'claim', owner: 'worker-a' })).toEqual({
			state: first.state,
			sendPermit: false
		})
		expect(() => transitionRetryWork(first.state, { type: 'claim', owner: 'worker-b' })).toThrow()
	})

	it.each(['succeeded', 'failed'] as const)('records %s once, without granting another permit', outcome => {
		const attempted = transitionRetryWork(pending, { type: 'claim', owner: 'worker-a' }).state
		expect(() => transitionRetryWork(attempted, { type: 'finish', owner: 'worker-b', outcome })).toThrow()
		const finished = transitionRetryWork(attempted, { type: 'finish', owner: 'worker-a', outcome })
		expect(finished).toEqual({ state: { status: outcome, owner: 'worker-a' }, sendPermit: false })
		expect(transitionRetryWork(finished.state, { type: 'finish', owner: 'worker-a', outcome })).toEqual({
			state: finished.state,
			sendPermit: false
		})
		expect(() => transitionRetryWork(finished.state, { type: 'claim', owner: 'worker-a' })).toThrow()
		const other = outcome === 'failed' ? 'succeeded' : 'failed'
		expect(() => transitionRetryWork(finished.state, { type: 'finish', owner: 'worker-a', outcome: other })).toThrow()
	})

	it('classifies an attempted send as unknown only under an explicit external fence', () => {
		const attempted: RetryWorkState = { status: 'attempted', owner: 'dead-worker' }
		expect(() => transitionRetryWork(attempted, { type: 'classify-unknown-after-fence', owner: 'other' })).toThrow()
		const unknown = transitionRetryWork(attempted, { type: 'classify-unknown-after-fence', owner: 'dead-worker' })
		expect(unknown).toEqual({ state: { status: 'unknown', owner: 'dead-worker' }, sendPermit: false })
		expect(transitionRetryWork(unknown.state, { type: 'classify-unknown-after-fence', owner: 'dead-worker' })).toEqual(
			unknown
		)
		expect(() =>
			transitionRetryWork(unknown.state, { type: 'finish', owner: 'dead-worker', outcome: 'succeeded' })
		).toThrow()
		expect(() => transitionRetryWork(unknown.state, { type: 'claim', owner: 'new-worker' })).toThrow()
	})

	it('cancels only pending work and never grants a send permit', () => {
		const result = transitionRetryWork(pending, { type: 'cancel' })
		expect(result).toEqual({ state: { status: 'cancelled' }, sendPermit: false })
		expect(transitionRetryWork(result.state, { type: 'cancel' })).toEqual(result)
		expect(() => transitionRetryWork(result.state, { type: 'claim', owner: 'worker' })).toThrow()
		expect(() => transitionRetryWork({ status: 'attempted', owner: 'worker' }, { type: 'cancel' })).toThrow()
	})

	it('fails closed on malformed persisted states and events', () => {
		expect(() => transitionRetryWork({ status: 'attempted' } as never, { type: 'cancel' })).toThrow()
		expect(() => transitionRetryWork({ status: 'unexpected' } as never, { type: 'cancel' })).toThrow()
		expect(() => transitionRetryWork(pending, { type: 'claim' } as never)).toThrow()
		expect(() =>
			transitionRetryWork({ status: 'attempted', owner: 'a' }, {
				type: 'finish',
				owner: 'a',
				outcome: 'other'
			} as never)
		).toThrow()
		expect(() => transitionRetryWork(pending, { type: 'other', owner: 'a' } as never)).toThrow()
	})

	it('rejects invalid owners', () => {
		for (const owner of ['', 'x'.repeat(257)]) {
			expect(() => transitionRetryWork(pending, { type: 'claim', owner })).toThrow('Invalid retry work owner')
		}
	})
})

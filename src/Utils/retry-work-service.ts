import {
	CONSERVATIVE_RETRY_TOKEN,
	type RetryWork,
	type RetryWorkAcceptance,
	type RetryWorkStore,
	type RetryWorkStrategy,
	type RetryWorkTransition
} from './retry-work-state'

/** Matching retained evidence is ambiguous: it may be a duplicate or a new request that reused an identity. */
export type RetryWorkServiceAcceptance = {
	status: Exclude<RetryWorkAcceptance['status'], 'duplicate'> | 'ambiguous'
	count: number
}

/** Identifier-free operation observations. Events count calls, not necessarily unique work items. */
export type RetryWorkObservation =
	| { operation: 'accept'; result: RetryWorkServiceAcceptance['status'] }
	| { operation: 'claim'; result: 'permitted' | 'duplicate' }
	| { operation: 'finish'; result: 'succeeded' | 'failed' }
	| { operation: 'cancel'; result: 'cancelled' }
	| { operation: 'inspect'; result: 'pending' | 'attempted' | 'empty' }
	| { operation: 'error'; during: 'accept' | 'claim' | 'finish' | 'cancel' | 'inspect' }

export type RetryExecutionResult =
	| { status: 'already-claimed' }
	| { status: 'completed'; outcome: 'succeeded' | 'failed' }

export type RetryWorkServiceOptions = {
	limit: number
	maxActive: number
	maxRetained: number
	/** Synchronous, identifier-free observation; exceptions do not alter committed work. */
	observe?: (event: RetryWorkObservation) => void
}

/**
 * Experimental storage-independent orchestration. It does not derive protocol
 * identity, migrate counters, send messages, fence owners, or authorize recovery.
 * All inputs require a trusted canonical identity and fenced migration. The
 * identified strategy also requires a verified attempt token. The conservative
 * strategy blocks all later requests for the same key. Not integrated into sockets.
 */
export class RetryWorkService {
	constructor(
		private readonly store: RetryWorkStore,
		private readonly options: RetryWorkServiceOptions
	) {
		if (!Number.isSafeInteger(options.limit) || options.limit < 0) throw new Error('Invalid retry work limit')
		if (!Number.isSafeInteger(options.maxActive) || options.maxActive < 1 || options.maxActive > 1000000) {
			throw new Error('Invalid retry work capacity')
		}

		if (!Number.isSafeInteger(options.maxRetained) || options.maxRetained < 1 || options.maxRetained > 100000000) {
			throw new Error('Invalid retry evidence capacity')
		}

		this.options = { ...options }
	}

	private observe(event: RetryWorkObservation) {
		try {
			this.options.observe?.(event)
		} catch {
			// A monitoring failure must never hide a committed claim or acceptance.
		}
	}

	private async run<T>(operation: 'accept' | 'claim' | 'finish' | 'cancel' | 'inspect', fn: () => T | Promise<T>) {
		try {
			return await fn()
		} catch (error) {
			this.observe({ operation: 'error', during: operation })
			throw error
		}
	}

	/**
	 * A matching token is reported as ambiguous, not accepted again. This does not
	 * cancel the originally accepted pending work. The token must still come from
	 * validated protocol evidence; this policy cannot detect different tokens for
	 * the same receipt. Initial requires a separately fenced migration.
	 */
	async accept(input: {
		key: string
		token: string
		workRef: string
		initial: number
	}): Promise<RetryWorkServiceAcceptance> {
		return this.acceptWithStrategy(input, 'identified')
	}

	/** Blocks every later request for this canonical identity, even if its count changes. */
	async acceptConservative(input: {
		key: string
		workRef: string
		initial: number
	}): Promise<RetryWorkServiceAcceptance> {
		return this.acceptWithStrategy({ ...input, token: CONSERVATIVE_RETRY_TOKEN }, 'conservative')
	}

	private async acceptWithStrategy(
		input: { key: string; token: string; workRef: string; initial: number },
		strategy: RetryWorkStrategy
	): Promise<RetryWorkServiceAcceptance> {
		const result = await this.run('accept', () =>
			this.store.acceptWork(
				input.key,
				this.options.limit,
				input.initial,
				input.token,
				input.workRef,
				this.options.maxActive,
				this.options.maxRetained,
				strategy
			)
		)
		const decision: RetryWorkServiceAcceptance = {
			status: result.status === 'duplicate' ? 'ambiguous' : result.status,
			count: result.count
		}
		this.observe({ operation: 'accept', result: decision.status })
		return decision
	}

	/** True only for the first durably committed claim. This service performs no network operation. */
	async claim(key: string, token: string, owner: string): Promise<RetryWorkTransition> {
		const result = await this.run('claim', () => this.store.transitionWork(key, token, { type: 'claim', owner }))
		this.observe({ operation: 'claim', result: result.sendPermit ? 'permitted' : 'duplicate' })
		return result
	}

	/**
	 * Claim and invoke exactly once per committed claim. A rejected callback,
	 * invalid outcome, process crash, or failed outcome commit leaves the work
	 * attempted: delivery is unknown and this method never automatically retries.
	 * The caller must load/validate the durable reference and enforce socket and
	 * session ownership; this wrapper does not fence an old worker.
	 */
	async executePending(
		key: string,
		token: string,
		owner: string,
		execute: () => Promise<'succeeded' | 'failed'>
	): Promise<RetryExecutionResult> {
		const claim = await this.claim(key, token, owner)
		if (!claim.sendPermit) return { status: 'already-claimed' }
		const outcome = await execute()
		if (outcome !== 'succeeded' && outcome !== 'failed') throw new Error('Invalid retry execution outcome')
		await this.finish(key, token, owner, outcome)
		return { status: 'completed', outcome }
	}

	async finish(
		key: string,
		token: string,
		owner: string,
		outcome: 'succeeded' | 'failed'
	): Promise<RetryWorkTransition> {
		const result = await this.run('finish', () =>
			this.store.transitionWork(key, token, { type: 'finish', owner, outcome })
		)
		this.observe({ operation: 'finish', result: outcome })
		return result
	}

	async cancel(key: string, token: string): Promise<RetryWorkTransition> {
		const result = await this.run('cancel', () => this.store.transitionWork(key, token, { type: 'cancel' }))
		this.observe({ operation: 'cancel', result: 'cancelled' })
		return result
	}

	/**
	 * Inspect one active record after a cursor; attempted work requires external
	 * fencing and reconciliation, never automatic reclaim. Concurrent changes may
	 * be missed; repeat passes. This is not a snapshot or an ownership claim.
	 */
	async inspectNext(after?: { key: string; token: string }): Promise<RetryWork | undefined> {
		const work = await this.run('inspect', async () => {
			const next = await this.store.nextActive(after)
			if (next && next.state.status !== 'pending' && next.state.status !== 'attempted') {
				throw new Error('Invalid active retry work')
			}

			return next
		})

		this.observe({
			operation: 'inspect',
			result: !work ? 'empty' : work.state.status === 'pending' ? 'pending' : 'attempted'
		})
		return work
	}
}

/** One opaque marker per canonical budget identity; not a wire-protocol attempt identifier. */
export const CONSERVATIVE_RETRY_TOKEN = 'retry-conservative-v1'
export type RetryWorkStrategy = 'identified' | 'conservative'

/** Driver-neutral durable work contract. Implementations must atomically fence strategies per key. */
export type RetryWork = { key: string; token: string; workRef: string; state: RetryWorkState }
export type RetryWorkAcceptance = {
	status: 'accepted' | 'duplicate' | 'exhausted' | 'full' | 'retention-full'
	count: number
}
type MaybePromise<T> = T | Promise<T>
export type RetryWorkStore = {
	acceptWork(
		key: string,
		limit: number,
		initial: number,
		token: string,
		workRef: string,
		maxActive: number,
		maxRetained: number,
		strategy?: RetryWorkStrategy
	): MaybePromise<RetryWorkAcceptance>
	getWork(key: string, token: string): MaybePromise<RetryWork | undefined>
	/** A keyset scan is not a consistent snapshot across calls. */
	nextActive(after?: { key: string; token: string }): MaybePromise<RetryWork | undefined>
	/** A send permit is returned only after the claim is committed. Fencing is external. */
	transitionWork(key: string, token: string, event: RetryWorkEvent): MaybePromise<RetryWorkTransition>
}

/** Pure transition contract only. No persistence, claims, or network effects are performed here. */
export type RetryWorkState =
	| { status: 'pending' }
	| { status: 'attempted'; owner: string }
	| { status: 'succeeded' | 'failed' | 'unknown'; owner: string }
	| { status: 'cancelled' }

export type RetryWorkEvent =
	| { type: 'claim'; owner: string }
	| { type: 'finish'; owner: string; outcome: 'succeeded' | 'failed' }
	| { type: 'classify-unknown-after-fence'; owner: string }
	| { type: 'cancel' }

export type RetryWorkTransition = {
	state: RetryWorkState
	/** True only for a new pending-to-attempted transition. Not a permit until persisted atomically. */
	sendPermit: boolean
}

/**
 * The caller must validate stored state, serialize transitions and commit before
 * using a permit. `classify-unknown-after-fence` asserts an external fence; this
 * function cannot verify it. Terminal outcomes never refund the retry budget.
 */
export function transitionRetryWork(state: RetryWorkState, event: RetryWorkEvent): RetryWorkTransition {
	if (!state || !event || typeof state !== 'object' || typeof event !== 'object') {
		throw new Error('Invalid retry work state or event')
	}

	if (!['pending', 'attempted', 'succeeded', 'failed', 'unknown', 'cancelled'].includes(state.status)) {
		throw new Error('Invalid retry work state')
	}

	if (
		state.status !== 'pending' &&
		state.status !== 'cancelled' &&
		(typeof state.owner !== 'string' || !state.owner || Buffer.byteLength(state.owner) > 256)
	) {
		throw new Error('Invalid retry work state owner')
	}

	if (event.type === 'finish' && event.outcome !== 'succeeded' && event.outcome !== 'failed') {
		throw new Error('Invalid retry work outcome')
	}

	if (
		event.type !== 'cancel' &&
		(!('owner' in event) || typeof event.owner !== 'string' || !event.owner || Buffer.byteLength(event.owner) > 256)
	) {
		throw new Error('Invalid retry work owner')
	}

	const unchanged = () => ({ state, sendPermit: false })
	switch (event.type) {
		case 'claim':
			if (state.status === 'pending') return { state: { status: 'attempted', owner: event.owner }, sendPermit: true }
			if (state.status === 'attempted' && state.owner === event.owner) return unchanged()
			throw new Error('Retry work is not pending')
		case 'finish':
			if (state.status === 'attempted' && state.owner === event.owner) {
				return { state: { status: event.outcome, owner: event.owner }, sendPermit: false }
			}

			if (state.status === event.outcome && state.owner === event.owner) return unchanged()
			throw new Error('Invalid retry work outcome')
		case 'classify-unknown-after-fence':
			if (state.status === 'attempted' && state.owner === event.owner) {
				return { state: { status: 'unknown', owner: event.owner }, sendPermit: false }
			}

			if (state.status === 'unknown' && state.owner === event.owner) return unchanged()
			throw new Error('Invalid retry work recovery')
		case 'cancel':
			if (state.status === 'pending') return { state: { status: 'cancelled' }, sendPermit: false }
			if (state.status === 'cancelled') return unchanged()
			throw new Error('Retry work cannot be cancelled')
		default:
			throw new Error('Invalid retry work event')
	}
}

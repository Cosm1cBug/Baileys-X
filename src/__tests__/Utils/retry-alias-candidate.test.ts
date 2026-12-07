import { retryAliasCandidate } from '../../Utils/retry-alias-candidate'
import { retryBudgetKey } from '../../Utils/retry-budget'

const pair = { pn: '111@s.whatsapp.net', lid: '999@lid' }

describe('experimental retry alias candidates', () => {
	it('maps an evidenced PN and LID to the same candidate without dropping devices', () => {
		for (const suffix of ['', ':0', ':2', ':99']) {
			expect(retryAliasCandidate(`111${suffix}@s.whatsapp.net`, pair)).toBe(`111${suffix}@s.whatsapp.net`)
			expect(retryAliasCandidate(`999${suffix}@lid`, pair)).toBe(`111${suffix}@s.whatsapp.net`)
		}

		expect(retryAliasCandidate('999:2@lid', pair)).not.toBe(retryAliasCandidate('999:3@lid', pair))
		expect(retryAliasCandidate('999@lid', pair)).not.toBe(retryAliasCandidate('999:0@lid', pair))
	})

	it('keeps hosted and regular identities separate', () => {
		const hosted = { pn: '111@hosted', lid: '999@hosted.lid' }
		expect(retryAliasCandidate('999:99@hosted.lid', hosted)).toBe('111:99@hosted')
		expect(() => retryAliasCandidate('999:99@lid', hosted)).toThrow()
		expect(() => retryAliasCandidate('999@hosted.lid', pair)).toThrow()
		expect(() => retryAliasCandidate('999@lid', { ...pair, pn: '111@hosted' })).toThrow()
	})

	it('rejects missing, contradictory and malformed mapping evidence without falling back', () => {
		for (const input of [
			'',
			'999:2:3@lid',
			'999:x@lid',
			'999:01@lid',
			'999:9007199254740992@lid',
			'@lid',
			'999_1@lid',
			'999@lid@lid',
			'other@g.us',
			'998@lid'
		]) {
			expect(() => retryAliasCandidate(input, pair)).toThrow()
		}

		expect(() => retryAliasCandidate('999@lid', undefined as never)).toThrow()
		expect(() => retryAliasCandidate('999@lid', { ...pair, pn: '111:2@s.whatsapp.net' })).toThrow()
		expect(() => retryAliasCandidate('999@lid', { pn: '999@lid', lid: '111@s.whatsapp.net' })).toThrow()
	})

	it('does not collapse independent budget dimensions when candidates are used', () => {
		const participant = retryAliasCandidate('999:2@lid', pair)
		const base = { chat: 'group@g.us', messageId: 'id', participant, direction: 'outgoing' as const }
		const keys = [
			base,
			{ ...base, chat: 'other@g.us' },
			{ ...base, messageId: 'other' },
			{ ...base, direction: 'incoming' as const },
			{ ...base, participant: retryAliasCandidate('999:3@lid', pair) }
		].map(retryBudgetKey)
		expect(new Set(keys).size).toBe(keys.length)
		expect(retryBudgetKey(base)).toBe(
			retryBudgetKey({ ...base, participant: retryAliasCandidate('111:2@s.whatsapp.net', pair) })
		)
	})
})

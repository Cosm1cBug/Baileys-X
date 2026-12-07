/**
 * Experimental alias candidate only. A pair must come from trusted, stable
 * external evidence. This function does not authenticate, pin or migrate it.
 * Do not use its output for retry admission until those gates are implemented.
 */
export type RetryAliasPair = { pn: string; lid: string }

type ParsedUser = { user: string; device: string | undefined; server: string }

function parseUser(jid: string): ParsedUser {
	if (typeof jid !== 'string' || Buffer.byteLength(jid) > 256) throw new Error('Invalid retry user JID')
	const match = /^(\d+)(?::(0|[1-9]\d*))?@(s\.whatsapp\.net|lid|hosted|hosted\.lid)$/.exec(jid)
	if (!match) throw new Error('Invalid retry user JID')
	const user = match[1]!
	const device = match[2]
	if (device !== undefined && !Number.isSafeInteger(Number(device))) throw new Error('Invalid retry device')
	return { user, device, server: match[3]! }
}

/** Strictly parse a user JID and return its user-level form. */
export function retryAliasUserJid(jid: string): string {
	const parsed = parseUser(jid)
	return `${parsed.user}@${parsed.server}`
}

/**
 * Produce a PN-form candidate from a supplied user-level PN/LID pair. Input
 * device is preserved exactly, including absent versus explicit zero. Hosted
 * and regular pairs are separate; cross-domain or unpaired inputs fail closed.
 * The caller must still prove and persist the mapping and reconcile old keys.
 */
export function retryAliasCandidate(jid: string, pair: RetryAliasPair): string {
	if (!pair || typeof pair !== 'object') throw new Error('Retry alias evidence required')
	const pn = parseUser(pair.pn)
	const lid = parseUser(pair.lid)
	const input = parseUser(jid)
	if (pn.device !== undefined || lid.device !== undefined) throw new Error('Retry alias pair must be user-level')
	if (
		!(
			(pn.server === 's.whatsapp.net' && lid.server === 'lid') ||
			(pn.server === 'hosted' && lid.server === 'hosted.lid')
		)
	) {
		throw new Error('Contradictory retry alias domains')
	}

	if (
		!(
			(input.server === pn.server && input.user === pn.user) ||
			(input.server === lid.server && input.user === lid.user)
		)
	) {
		throw new Error('Retry alias does not match evidence')
	}

	return `${pn.user}${input.device === undefined ? '' : `:${input.device}`}@${pn.server}`
}

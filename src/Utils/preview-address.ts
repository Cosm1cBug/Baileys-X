import { BlockList, isIP } from 'net'

// Based on link-preview safety ideas from velowa (https://github.com/7ucg/velowa) by Baron - velowa License.
// Deny special-purpose IPv4 ranges, including private, shared, documentation,
// benchmarking, multicast and reserved space. Exceptions within these ranges
// are intentionally not allowed for untrusted previews.
const blockedV4 = new BlockList()
for (const [subnet, prefix] of [
	['0.0.0.0', 8],
	['10.0.0.0', 8],
	['100.64.0.0', 10],
	['127.0.0.0', 8],
	['169.254.0.0', 16],
	['172.16.0.0', 12],
	['192.0.0.0', 24],
	['192.0.2.0', 24],
	['192.88.99.0', 24],
	['192.168.0.0', 16],
	['198.18.0.0', 15],
	['198.51.100.0', 24],
	['203.0.113.0', 24],
	['224.0.0.0', 4],
	['240.0.0.0', 4]
] as const) {
	blockedV4.addSubnet(subnet, prefix, 'ipv4')
}

// Only native global unicast is eligible. Exclude special-purpose, documentation
// and transition ranges within it; in particular, do not accept mapped IPv4.
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
const blockedV6 = new BlockList()
for (const [subnet, prefix] of [
	['2001::', 23],
	['2001:db8::', 32],
	['2002::', 16],
	['3fff::', 20]
] as const) {
	blockedV6.addSubnet(subnet, prefix, 'ipv6')
}

/** Conservative address policy for network requests made on behalf of previews. */
export const isPublicPreviewAddress = (address: string): boolean => {
	if (address.includes('%')) return false
	const family = isIP(address)
	if (family === 4) return !blockedV4.check(address, 'ipv4')
	if (family === 6) return globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6')
	return false
}

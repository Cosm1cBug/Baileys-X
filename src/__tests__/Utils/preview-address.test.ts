import { isPublicPreviewAddress } from '../../Utils/preview-address'

describe('preview address policy', () => {
	it.each([
		'0.0.0.1',
		'10.0.0.1',
		'100.64.0.1',
		'127.0.0.1',
		'169.254.169.254',
		'172.31.255.1',
		'192.0.0.9',
		'192.0.2.1',
		'192.88.99.1',
		'192.168.1.1',
		'198.18.0.1',
		'198.51.100.1',
		'203.0.113.1',
		'224.0.0.1',
		'255.255.255.255',
		'::',
		'::1',
		'::ffff:127.0.0.1',
		'::ffff:7f00:1',
		'64:ff9b::7f00:1',
		'fc00::1',
		'fd00::1',
		'fe80::1',
		'fe80::1%eth0',
		'ff02::1',
		'2001:db8::1',
		'2001::1',
		'2002:7f00:1::',
		'3fff::1',
		'not-an-ip',
		''
	])('rejects %s', address => {
		expect(isPublicPreviewAddress(address)).toBe(false)
	})

	it.each(['1.1.1.1', '8.8.8.8', '172.15.255.255', '172.32.0.1', '2606:4700:4700::1111', '2001:4860:4860::8888'])(
		'allows public address %s',
		address => {
			expect(isPublicPreviewAddress(address)).toBe(true)
		}
	)
})

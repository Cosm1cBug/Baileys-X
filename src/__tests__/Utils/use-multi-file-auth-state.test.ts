import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { useMultiFileAuthState } from '../../Utils/use-multi-file-auth-state'

describe('useMultiFileAuthState writes', () => {
	let folder: string

	beforeEach(async () => {
		folder = await mkdtemp(join(tmpdir(), 'baileys-auth-'))
	})

	afterEach(async () => {
		await rm(folder, { recursive: true, force: true })
	})

	it.each(['{truncated', '', 'null', 'false', '0', '[]', '"bad"'])(
		'fails closed on existing malformed credentials %j',
		async invalid => {
			await writeFile(join(folder, 'creds.json'), invalid)
			await expect(useMultiFileAuthState(folder)).rejects.toThrow('Auth file is corrupt or unreadable')
			expect(await readFile(join(folder, 'creds.json'), 'utf-8')).toBe(invalid)
		}
	)

	it('does not interpret an unreadable key file as a missing key', async () => {
		const { state } = await useMultiFileAuthState(folder)
		await writeFile(join(folder, 'session-bad.json'), '{truncated')
		await expect(state.keys.get('session', ['bad'])).rejects.toThrow('Auth file is corrupt or unreadable')
		expect(await readFile(join(folder, 'session-bad.json'), 'utf-8')).toBe('{truncated')
	})

	it('preserves read I/O errors instead of reporting missing state', async () => {
		const { state } = await useMultiFileAuthState(folder)
		await mkdir(join(folder, 'session-bad.json'))
		await expect(state.keys.get('session', ['bad'])).rejects.toMatchObject({ code: 'EISDIR' })
	})

	it('propagates deletion errors rather than reporting a successful key delete', async () => {
		const { state } = await useMultiFileAuthState(folder)
		await mkdir(join(folder, 'session-bad.json'))
		await expect(state.keys.set({ session: { bad: null } })).rejects.toThrow()
	})

	it('escapes Windows and POSIX separators in key ids for writes, reads and deletes', async () => {
		const { state } = await useMultiFileAuthState(folder)
		const id = '..\\..\\outside/target:device'
		const value = Buffer.from('sender-key')
		await state.keys.set({ 'sender-key': { [id]: value } })
		expect(await readdir(folder)).toEqual(['sender-key-..__..__outside__target-device.json'])
		expect((await state.keys.get('sender-key', [id]))[id]).toEqual(value)
		await state.keys.set({ 'sender-key': { [id]: null } })
		expect(await readdir(folder)).toEqual([])
	})

	it('saveCreds leaves a parseable creds.json and no temp file behind', async () => {
		const { saveCreds } = await useMultiFileAuthState(folder)
		await saveCreds()

		const raw = await readFile(join(folder, 'creds.json'), 'utf-8')
		expect(() => JSON.parse(raw)).not.toThrow()
		expect((await readdir(folder)).filter(f => f !== 'creds.json')).toEqual([])
	})

	// file modes are not meaningful on Windows
	;(process.platform === 'win32' ? it.skip : it)('keeps the permissions of an existing creds.json', async () => {
		const { saveCreds } = await useMultiFileAuthState(folder)
		await saveCreds()
		await chmod(join(folder, 'creds.json'), 0o600)

		await saveCreds()
		expect((await stat(join(folder, 'creds.json'))).mode & 0o777).toBe(0o600)
	})

	it('never exposes a truncated creds.json while saving', async () => {
		// A process killed mid-write leaves whatever is on disk at that instant.
		// With an in-place writeFile that can be an empty or half-written file,
		// which readData turns into null and the caller into brand-new creds.
		const { state, saveCreds } = await useMultiFileAuthState(folder)
		const creds = state.creds as unknown as Record<string, unknown>
		creds.padding = 'a'.repeat(20 * 1024 * 1024)
		await saveCreds()

		creds.padding = 'b'.repeat(20 * 1024 * 1024)
		let done = false
		const saving = saveCreds().finally(() => {
			done = true
		})

		const torn: number[] = []
		while (!done) {
			const raw = await readFile(join(folder, 'creds.json'), 'utf-8').catch(() => '')
			try {
				JSON.parse(raw)
			} catch {
				torn.push(raw.length)
			}

			// yield between reads: a reader that never closes the file blocks rename on Windows
			await new Promise(resolve => setTimeout(resolve, 1))
		}

		await saving
		expect(torn).toEqual([])
	})
})

export async function openRetryTestDatabase(path) {
	if (process.env.RETRY_SQLITE_DRIVER === 'better-sqlite3') {
		const { default: Database } = await import('better-sqlite3')
		return new Database(path)
	}
	const { DatabaseSync } = await import('node:sqlite')
	return new DatabaseSync(path)
}

/** Minimal in-memory TTL cache; callers decide what to do on miss. */
export class TTLCache<V extends NonNullable<unknown> | null> {
	private readonly entries = new Map<string, { value: V; expiresAt: number }>();
	private readonly ttlMs: number;

	constructor(ttlMs: number) {
		this.ttlMs = ttlMs;
	}

	get(key: string): V | undefined {
		const entry = this.entries.get(key);
		if (!entry)
			return undefined;

		if (entry.expiresAt <= Date.now()) {
			this.entries.delete(key);
			return undefined;
		}

		return entry.value;
	}

	set(key: string, value: V): void {
		this.entries.set(key, { value, expiresAt: Date.now() + this.ttlMs });
	}

	has(key: string): boolean {
		return this.get(key) !== undefined;
	}
}

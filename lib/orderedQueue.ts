/** Resolves to the fallback if the promise takes too long. */
export const within = async <T, F>(promise: Promise<T>, ms: number, fallback: F): Promise<T | F> => {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<F>(resolve => {
		timer = setTimeout(resolve, ms, fallback);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
	}
};

/** Prepares things at the same time but finishes them one by one, in the order they came in. */
export class OrderedQueue {
	private tail: Promise<void> = Promise.resolve();
	private readonly onError: (error: unknown) => void;

	constructor(onError: (error: unknown) => void) {
		this.onError = onError;
	}

	add<T>(prepared: Promise<T>, finish: (value: T) => void | Promise<void>): void {
		// it may fail while an earlier one is still busy
		prepared.catch(() => {});
		this.tail = this.tail.then(async () => {
			try {
				await finish(await prepared);
			} catch (error) {
				this.onError(error);
			}
		});
	}
}

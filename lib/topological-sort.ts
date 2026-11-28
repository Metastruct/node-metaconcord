export function topologicalSort<T>(
	graph: ReadonlyMap<T, readonly T[]>,
	describe: (node: T) => string = String,
): T[] {
	const sorted: T[] = [];
	const completed = new Set<T>();

	const path: T[] = [];
	const activeIndex = new Map<T, number>();

	function visit(node: T): void {
		const cycleStart = activeIndex.get(node);

		if (cycleStart !== undefined) {
			const cycle = [...path.slice(cycleStart), node];

			throw new Error(
				`Dependency cycle: ${cycle.map(describe).join(" -> ")}`,
			);
		}

		if (completed.has(node)) {
			return;
		}

		const dependencies = graph.get(node);

		if (dependencies === undefined) {
			throw new Error(`Missing graph entry for ${describe(node)}`);
		}

		activeIndex.set(node, path.length);
		path.push(node);

		for (const dependency of dependencies) {
			if (!graph.has(dependency)) {
				throw new Error(
					`Missing dependency: ${describe(node)} requires ${describe(dependency)}`,
				);
			}

			visit(dependency);
		}

		path.pop();
		activeIndex.delete(node);
		completed.add(node);

		sorted.push(node);
	}

	for (const node of graph.keys()) {
		visit(node);
	}

	return sorted;
}

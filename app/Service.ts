import type { Container } from "./Container.ts";
import type { ServiceMap } from "./services/index.ts";
import type { ServiceName } from "./services/types.ts";

/** Thrown by getService for a service the current run doesn't include. */
export class ServiceNotEnabledError extends Error {
	constructor(serviceName: string) {
		super(`service ${serviceName} is not enabled on this instance`);
	}
}

/**
 * What a service needs from the others, in two tiers:
 *
 * - hard: init()/start() touches it, so the boot fails with a clear error
 *   if it is missing. Add the missing service to METACONCORD_SERVICES or
 *   drop the dependent one. Also drives boot order: hard dependencies are
 *   always initialized before their dependents.
 * - soft: only needed while handling messages/requests, so the dependent
 *   service still runs without it; the features using it degrade (503 or
 *   no-op). Declare these and read them with tryService().
 *
 * `as const` on the declaration is what makes the names compile-checked
 * against the known service names.
 */
export type Dependencies = {
	readonly hard: readonly ServiceName[];
	readonly soft: readonly ServiceName[];
};

/** The dependency set of a service that needs no other service. */
export type NoDependencies = { readonly hard: readonly []; readonly soft: readonly [] };

export abstract class Service<D extends Dependencies = NoDependencies> {
	abstract readonly name: ServiceName;
	/**
	 * This service's dependency declaration, repeated by every concrete
	 * service as `override readonly dependencies = dependencies;` where
	 * `dependencies` is the same `as const` object passed to
	 * `Service<...>`. The container reads it for validation, warnings and
	 * boot order, so this single declaration is the source of truth. Being
	 * abstract and typed as D makes a missing or mismatched override a
	 * compile error (the class stops being instantiable, or the override
	 * fails to typecheck).
	 */
	abstract readonly dependencies: D;

	static withDependencies<
		const H extends Dependencies["hard"] = readonly [],
		const S extends Dependencies["soft"] = readonly [],
	>(deps: { hard?: H, soft?: S }) {
		const dependencies = {
			hard: deps.hard ?? [],
			soft: deps.soft ?? [],
		};

		abstract class DeclaredService extends this<typeof dependencies> {
			override readonly dependencies = dependencies;
		}

		return DeclaredService;
	}

	static readonly withoutDependencies = Service.withDependencies({});

	/**
	 * The full, untyped container. Prefer getService()/tryService(), which
	 * are restricted to this service's declared dependencies; reach for the
	 * container directly only from module-level code that isn't tied to one
	 * service's declaration (API handlers, discord modules, game handlers).
	 */
	readonly #container: Container;

	constructor(container: Container) {
		this.#container = container;
	}

	/** Automatically returns a required service based on the configured dependencies. */
	public queryService<N extends D["hard"][number]>(name: N): ServiceMap[N];
	/** Automatically returns an optional service based on the configured dependencies. */
	public queryService<N extends D["soft"][number]>(name: N): ServiceMap[N] | undefined;
	public queryService<N extends keyof ServiceMap>(name: N): ServiceMap[N] | undefined {
		return this.dependencies.hard.includes(name) ? this.#container.getService(name) : this.#container.tryService(name);
	}

	/** A hard dependency: enabled and initialized before this service's init(). */
	public getService<N extends D["hard"][number]>(name: N): ServiceMap[N] {
		return this.#container.getService(name);
	}

	/** A soft dependency: the service, or undefined when it isn't enabled. */
	public tryService<N extends D["soft"][number]>(name: N): ServiceMap[N] | undefined {
		return this.#container.tryService(name);
	}

	/**
	 * Discouraged: require initialized soft dependency (behaves like {@link getService} for soft deps).
	 * Ideally, consider making the service a hard dependency or use {@link tryService}.
	 * */
	public tryOrFailService<N extends ServiceName>(name: N): ServiceMap[N] {
		return this.#container.getService(name);
	}

	async init(): Promise<void> {}

	/** Runs after every service has initialized; open sockets/ports here. */
	async start(): Promise<void> {}
}

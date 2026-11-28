import type { NextFunction, Request, Response } from "express";

import { topologicalSort } from "#lib/topological-sort";
import { entriesOf } from "#utils";
import type { App } from "./index.ts";
import { type Dependencies, type Service, ServiceNotEnabledError } from "./Service.ts";
import type { ServiceMap } from "./services/index.ts";
import type { ServiceName, ServiceProvider } from "./services/types.ts";

export class Container {
	readonly app: App;
	private providers: ServiceProvider[];
	private services: Partial<ServiceMap> = {};

	constructor(app: App, providers: ServiceProvider[]) {
		this.app = app;
		this.providers = providers;
	}

	getProviders(): ServiceProvider[] {
		return this.providers;
	}

	getServices() {
		return this.services;
	}

	addService<K extends ServiceName>(service: ServiceMap[K] & { readonly name: K }): void {
		this.services[service.name] = service;
	}

	validateRequirements(): void {
		for (const [name, service] of entriesOf(this.services as Required<ServiceMap>)) {
			for (const requirement of service.dependencies.hard) {
				if (!this.services[name]) {
					throw new Error(
						`service ${name} requires ${requirement}, which is not enabled — add it to METACONCORD_SERVICES or drop ${name}`
					);
				}
			}
		}
		for (const [name, service] of Object.entries(this.services as Required<ServiceMap>)) {
			for (const requirement of service.dependencies.soft) {
				if (!this.services[requirement]) {
					console.warn(
						`[container] ${name} running without ${requirement}: related features are disabled`
					);
				}
			}
		}
	}

	private bootOrder(): Service<Dependencies>[] {
		const servicesByName = new Map<ServiceName, Service<Dependencies>>();
		const graph = new Map<ServiceName, readonly ServiceName[]>();

		for (const service of Object.values(this.services)) {
			if (servicesByName.has(service.name)) {
				throw new Error(`Duplicate service name: ${service.name}`);
			}

			servicesByName.set(service.name, service);
			graph.set(service.name, service.dependencies.hard);
		}

		return topologicalSort(graph).map(
			name => servicesByName.get(name)!,
		);
	}

	async initServices(): Promise<void> {
		this.validateRequirements();
		const order = this.bootOrder();
		for (const service of order) {
			await service.init();
		}
		for (const service of order) {
			await service.start();
		}
	}

	/** Throws when the service isn't part of this run; use tryService to check. */
	getService<ServiceName extends keyof ServiceMap>(service: ServiceName): ServiceMap[ServiceName] {
		const found = this.services[service];
		if (!found) throw new ServiceNotEnabledError(service);
		return found;
	}

	/** Like getService, but undefined when the service isn't enabled. */
	tryService<ServiceName extends keyof ServiceMap>(service: ServiceName): ServiceMap[ServiceName] | undefined {
		return this.services[service];
	}

	/** True when the service is enabled (not necessarily ready). */
	has(name: ServiceName): boolean {
		return !!this.services[name];
	}

	/** Express middleware: 503 unless every named service is enabled. */
	requireServices(...names: ServiceName[]) {
		return (_req: Request, res: Response, next: NextFunction): void => {
			const missing = names.filter(name => !this.has(name));
			if (missing.length > 0) {
				res.status(503).json({
					error: `${missing.join(", ")} not enabled on this instance`,
				});
				return;
			}
			next();
		};
	}
}

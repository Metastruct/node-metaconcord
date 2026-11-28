import type { Kysely } from "kysely";

import { Service } from "../../Service.ts";

/**
 * Base service exposing a schema-typed Kysely database instance.
 * @typeParam T - Database schema mapping table names to their row types.
 * @typeParam D - The service's dependency declaration.
 */
export abstract class DBService<T> extends Service.withoutDependencies {
	abstract get db(): Kysely<T>;
}

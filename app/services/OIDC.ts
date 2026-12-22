import { Ajv2020 as Ajv } from "ajv/dist/2020.js";
import AjvFormats from "ajv-formats";
import crypto from "node:crypto";
import {
	type Account,
	type AccountClaims,
	type Adapter,
	type AdapterPayload,
	type ClientMetadata,
	errors,
	Provider,
	type Session,
} from "oidc-provider";

import jwksSchema from "#/schemas/jwks.schema.json" with { type: "json" };
import { logger } from "#lib/logger";
import type { Container } from "../Container.ts";
import { Service } from "../Service.ts";
import { Accounts, EMAIL_LOGIN_PROVIDERS } from "./Accounts.ts";
import type { LocalDB } from "./sql/LocalDB.ts";
import { getSessionAccountId } from "./webapp/api/auth/session.ts";

import jwks from "#config/jwks.json" with { type: "json" };
import OIDCConfig from "#config/oidc.json" with { type: "json" };

const log = logger(import.meta);

const esc = (value: unknown) =>
	String(value).replaceAll(/[&<>"]/g, ch => `&#${ch.codePointAt(0)};`);

const wantsSteam = (scopes: string | undefined): boolean =>
	scopes?.split(" ").includes("steam") ?? false;

const ajv = new Ajv();
AjvFormats.default(ajv);
const validateJwks = ajv.compile(jwksSchema);

const jwksIsValid = validateJwks(jwks);

/**
 * An OpenID Connect provider mounted on the WebApp, so other sites can log in
 * with the same metastruct account. The issuer is the site root, so the
 * endpoints land at /oauth/authorize, /oauth/token and /oauth/userinfo.
 * Identities come from the website session cookie (see webapp/api/auth/session),
 * state is stored in sqlite via SQL. Clients are declared in config/oidc.json,
 * no dynamic registration.
 */

export class OIDC extends Service.withDependencies({ hard: ["WebApp", "LocalDB", "Accounts"] }) {
	override readonly name = "OIDC";

	config = OIDCConfig;
	provider!: Provider;

	override async init(): Promise<void> {
		const webApp = this.getService("WebApp");
		const localDB = this.getService("LocalDB");
		const accounts = this.getService("Accounts");

		if (!jwksIsValid) {
			log.error("Invalid config: the provided jwks fails the schema validation. Falling back to development signing keys.");
		}

		const clients = this.config.clients.map(client => ({
			...client,
			response_types: client.response_types as
				| Array<| "code"
						| "id_token"
						| "id_token token"
						| "code id_token"
						| "code token"
						| "code id_token token"
						| "none">
				| undefined,
			id_token_signed_response_alg:
				client.id_token_signed_response_alg as ClientMetadata["id_token_signed_response_alg"],
		}));

		this.provider = new Provider(this.config.issuer, {
			adapter: makeAdapter(localDB),
			jwks: jwksIsValid ? jwks : undefined,
			clients,
			routes: {
				authorization: "/oauth/authorize",
				token: "/oauth/token",
				userinfo: "/oauth/userinfo",
				jwks: "/oauth/jwks",
				introspection: "/oauth/token/introspection",
				revocation: "/oauth/token/revocation",
				end_session: "/oauth/session/end",
			},
			claims: {
				profile: ["name", "displayName", "preferred_username", "roles"],
				email: ["email", "email_verified"],
				// for sites about players, the interaction below makes sure there is a link
				steam: ["steamid", "steam_avatar"],
			},
			extraTokenClaims: async (_ctx, token) =>
				"accountId" in token && token.accountId
					? { username: (await accounts.get(Number(token.accountId)))?.displayName }
					: undefined,
			findAccount: async (ctx, id): Promise<Account | undefined> => {
				const account = await accounts.get(Number(id));
				if (!account) {
					// The session can outlive deleted accounts. Resetting it to
					// logged-out (instead of destroying it) keeps its uid, so the
					// browser recovers without an "authentication session mismatch".
					const session: (Session & { touched?: boolean}) | undefined = ctx.oidc?.session;
					if (session) {
						delete session.accountId;
						delete session.loginTs;
						delete session.amr;
						delete session.acr;
						delete session.authorizations;
						delete session.state;
						session.touched = true; // persisted by ensureSessionSave
					}
					throw new errors.SessionNotFound("account no longer exists");
				}
				return {
					accountId: id,
					claims: async (_use, scope): Promise<AccountClaims> => {
						// a verified email captured at OAuth login; accounts with none get
						// none, and clients that require one will reject the login.
						const verifiedEmail = account.links.find(
							link => link.emailVerified && link.email
						);
						const claims: AccountClaims = {
							sub: id,
							name: account.displayName,
							preferred_username: account.displayName,
							roles: account.roles,
						};
						if (scope?.includes("email") && verifiedEmail?.email) {
							claims.email = verifiedEmail.email;
							// some clients refuse logins unless this is explicitly true,
							// absent is not good enough
							claims.email_verified = true;
						}
						const steam = Accounts.verifiedLink(account, "steam");
						if (steam && wantsSteam(scope)) {
							claims.steamid = steam.providerId;
							// empty when Steam's API was down during the login
							if (steam.avatar) claims.steam_avatar = steam.avatar;
						}
						return claims;
					},
				};
			},
			interactions: {
				// handled by the express route registered below
				url: (_ctx, interaction) => `/oauth/interaction/${interaction.uid}`,
			},
			features: {
				// interactions are handled by the route below, no built-in views
				devInteractions: { enabled: false },
			},
			renderError: async (ctx, out, error) => {
				log.error(
					{ err: error, out, query: ctx.query, client_id: ctx.query.client_id },
					`oidc error on ${ctx.path}`
				);
				ctx.type = "html";
				ctx.body =
					"<h1>SSO error</h1>" +
					`<p><code>${esc(out.error)}${out.error_description ? `: ${esc(out.error_description)}` : ""}</code></p>` +
					"<p>If this happened while logging in, the parameters the login site sent were rejected. " +
					"Plain visits to this URL without parameters is expected to fail like this.</p>";
			},
			cookies: {
				keys: [OIDCConfig.cookieKeys],
				short: { sameSite: "none" },
				long: {
					signed: true,
					sameSite: "lax",
					domain: ".metastruct.net",
				},
			},
			ttl: {
				Interaction: 60 * 60,
				Session: 30 * 24 * 60 * 60, // matches the webapp session cookie
				Grant: 30 * 24 * 60 * 60,
				AccessToken: 60 * 60,
				RefreshToken: 90 * 24 * 60 * 60,
				IdToken: 60 * 60,
				AuthorizationCode: 10 * 60,
			},
		});

		this.provider.proxy = true;

		// The provider only checks client_id presence and uniqueness for statically
		// configured clients. Run each client through the same schema the
		// authorization endpoint would, so config/jwks mismatches (e.g. an
		// id_token_signed_response_alg no configured key can sign with) fail
		// startup instead of 400-ing every login.
		for (const client of clients) {
			try {
				await this.provider.Client.validate(client);
			} catch (error) {
				if (error instanceof errors.InvalidClientMetadata) {
					const reason = error.error_description ?? error.message;
					log.error(
						{ err: error, client_id: client.client_id },
						`Invalid OIDC client configuration for "${client.client_id}": ${reason}`
					);
					throw new Error(
						`Invalid OIDC client configuration for "${client.client_id}": ${reason}`,
						{ cause: error }
					);
				}
				throw error;
			}
		}

		// A stale _session cookie (a leftover host-only copy from before the
		// cookie gained its Domain attribute, or one the database no longer
		// resolves) shadows every fresh one, so logins keep failing with
		// "authentication session mismatch". The header can't say which variant
		// holds it, so scrub in two passes: host-only first, then the domain one.
		const secureCookies = this.config.issuer.startsWith("https:");
		const cookieDomain = ".metastruct.net"; // mirrors cookies.long.domain above
		const sessionSig = (value: string) =>
			crypto
				.createHmac("sha1", this.config.cookieKeys)
				.update(`_session=${value}`)
				.digest("base64")
				.replaceAll("+", "-")
				.replaceAll("/", "_")
				.replace(/=+$/, "");
		const clearCookie = (name: string, domain?: string) =>
			`${name}=; path=/; max-age=0; expires=Thu, 01 Jan 1970 00:00:00 GMT; httpOnly` +
			(domain ? `; domain=${domain}` : "") +
			(secureCookies ? "; secure" : "");
		webApp.app.use("/oauth", async (req, res, next) => {
			try {
				// only navigations: token endpoints authenticate by credentials
				if (req.method !== "GET") return next();
				const attempt = Number(req.cookies?.__mcscrub ?? 0);
				const header = req.headers.cookie ?? "";
				const values = header.matchAll(/(?:^|; *)_session=([^;]*)/g)
					.map(m => m[1])
					.filter(value => value !== "")
					.toArray();
				if (values.length === 0) return next();
				const sigs = new Set(header.matchAll(/(?:^|; *)_session\.sig=([^;]*)/g).map(m => m[1]));
				const sessionAdapter = this.provider.Session.adapter;
				const resolvable = await Promise.all(
					values.map(
						async value =>
							sigs.has(sessionSig(value)) &&
							!!(await sessionAdapter.find(value))
					)
				);
				if (resolvable.every(Boolean)) {
					// duplicates: oidc-provider reads only the first cookie, so drop
					// the shadowing host-only copy (the domain one holds the session)
					if (values.length > 1)
						res.append("Set-Cookie", [
							clearCookie("_session"),
							clearCookie("_session.sig"),
						]);
					return next();
				}
				if (attempt >= 2) return next(); // give up, the error page says to retry
				log.info(
					{ cookies: values.length, attempt: attempt + 1 },
					`stale oidc session cookie on ${req.path}, scrubbing`
				);
				res.append(
					"Set-Cookie",
					attempt === 0
						? [clearCookie("_session"), clearCookie("_session.sig")]
						: [
							clearCookie("_session", cookieDomain),
							clearCookie("_session.sig", cookieDomain),
						]
				);
				res.cookie("__mcscrub", String(attempt + 1), {
					httpOnly: true,
					maxAge: 60_000,
					path: "/oauth",
				});
				res.redirect(req.originalUrl);
			} catch (error) {
				log.error(error, "oidc session cookie scrub failed");
				next();
			}
		});

		// Interaction endpoint, handled by express before the koa app below. The
		// webapp cookie-parser is active here, so the session cookie just works.
		webApp.app.get("/oauth/interaction/:uid", async (req, res) => {
			try {
				await this.provider.interactionDetails(req, res);
			} catch {
				res.status(410).type("html").send(expiredPage());
				return;
			}
			const accountId = getSessionAccountId(req);
			const interaction = (await this.provider.interactionDetails(req, res)) as unknown as {
				params: { client_id: string; scope?: string };
				prompt: {
					name: string;
					reasons: string[];
					details: { missingOIDCScope?: string[]; missingOIDCClaims?: string[] };
				};
			};
			const needsEmail = interaction.params.scope?.includes("email") ?? false;
			const needsSteam = wantsSteam(interaction.params.scope);
			// a Steam login has no email, sites that want both get the Steam link in a second step
			const steamOnly = needsSteam && !needsEmail;
			const account = accountId ? await accounts.get(accountId) : undefined;
			const hasEmail =
				!!account && account.links.some(link => link.emailVerified && link.email);
			if (!account || (needsEmail && !hasEmail)) {
				let message = "Pick any platform. Others can be linked afterwards from your profile.";
				if (account) {
					message = "You are logged in, but this site needs a login with a verified email. Continue with one of these to link it to your account.";
				} else if (steamOnly) {
					message = "This site needs to know your Steam account.";
				}
				res.type("html").send(
					loginPickerPage(req.params.uid, message, steamOnly ? ["steam"] : SSO_LOGIN_PROVIDERS)
				);
				return;
			}
			if (needsSteam && !Accounts.verifiedLink(account, "steam")) {
				const message = "You are logged in, but this site needs to know your Steam account. Continue with Steam to link it to your account.";
				res.type("html").send(loginPickerPage(req.params.uid, message, ["steam"]));
				return;
			}
			try {
				const { prompt, params } = interaction;
				log.debug(
					`interaction ${req.params.uid}: prompt=${prompt.name} reasons=${prompt.reasons.join(",")} missing=${prompt.details.missingOIDCScope?.join(" ") ?? "-"}`
				);
				let result: { login: { accountId: string }; consent?: { grantId: string } };
				if (prompt.details.missingOIDCScope) {
					// the Grant class is instantiated per provider, only reachable off
					// the instance
					const grant = new this.provider.Grant({
						accountId: String(accountId),
						clientId: params.client_id,
					});
					grant.addOIDCScope(prompt.details.missingOIDCScope.join(" "));
					if (prompt.details.missingOIDCClaims) {
						grant.addOIDCClaims(prompt.details.missingOIDCClaims);
					}
					result = {
						login: { accountId: String(accountId) },
						consent: { grantId: await grant.save() },
					};
				} else {
					result = { login: { accountId: String(accountId) } };
				}
				await this.provider.interactionFinished(req, res, result, {
					mergeWithLastSubmission: true,
				});
			} catch (error) {
				log.error(error, `interaction ${req.params.uid} failed`);
				throw error;
			}
		});

		log.info(`OIDC provider mounted at ${this.config.issuer}`);
	}

	override async start(): Promise<void> {
		const webApp = this.getService("WebApp");
		webApp.app.use(this.provider.callback());
	}
}

const LOGIN_PICKER_LABELS: Record<string, string> = {
	discord: "Discord",
	steam: "Steam",
	github: "GitHub",
	gitlab: "GitLab",
};

const LOGIN_PICKER_COLORS: Record<string, string> = {
	discord: "#5865f2",
	steam: "#1b2838",
	github: "#24292f",
	gitlab: "#e24329",
};

/**
 * Providers offered on the SSO login picker: only those whose login captures
 * a verified email, since SSO clients may require one.
 */
const SSO_LOGIN_PROVIDERS = EMAIL_LOGIN_PROVIDERS;

/** Shown when the interaction behind a login link has expired or was consumed. */
function expiredPage(): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>Login expired - Meta Construct</title>
	<style>
		body { font-family: "Open Sans", system-ui, sans-serif; font-size: 14px;
			background: #212121; color: #fefefe; margin: 0;
			display: grid; place-items: center; min-height: 100vh; }
		main { background: #4a4a4a; padding: 2rem 2.5rem; border-radius: 4px;
			width: min(24rem, 90vw); box-sizing: border-box; }
		h1 { font-size: 1.4rem; font-weight: 600; margin: 0 0 .5rem; }
		p { color: #eeeeee; font-size: .875rem; margin: 0; }
	</style>
</head>
<body>
	<main>
		<h1>Login expired</h1>
		<p>This login link is no longer valid. Go back to the site that sent you
		here and start the login again.</p>
	</main>
</body>
</html>`;
}

function loginPickerPage(uid: string, message: string, providers: readonly string[]): string {
	const uidSafe = /^[a-zA-Z0-9_-]+$/.test(uid) ? uid : "";
	const redirect = encodeURIComponent(`/oauth/interaction/${uidSafe}`);
	const buttons = providers.map(
		provider =>
			`<a class="provider" style="background:${LOGIN_PICKER_COLORS[provider] ?? "#444"}" href="/auth/${provider}?redirect=${redirect}&target=self"><img src="/dashboard/static/icons/${provider}.svg" alt="" aria-hidden="true">Continue with ${LOGIN_PICKER_LABELS[provider] ?? provider}</a>`
	).join("\n\t\t");
	return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<title>Log in - Meta Construct</title>
	<link rel="preconnect" href="https://fonts.googleapis.com">
	<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Open+Sans:wght@400;600&display=swap">
	<style>
		body { font-family: "Open Sans", system-ui, sans-serif; font-size: 14px;
			background: #212121; color: #fefefe; margin: 0;
			display: grid; place-items: center; min-height: 100vh; }
		main { background: #4a4a4a; padding: 2rem 2.5rem; border-radius: 4px;
			width: min(24rem, 90vw); box-sizing: border-box; }
		h1 { font-size: 1.6rem; font-weight: 600; margin: 0 0 .25rem; color: #fefefe; }
		h1::after { content: ""; display: block; width: 3rem; height: 3px;
			background: #0ce3ac; margin-top: .5rem; border-radius: 2px; }
		p { color: #eeeeee; font-size: .875rem; margin: .75rem 0 1.25rem; }
		.provider { display: flex; align-items: center; gap: .75rem;
			padding: .7rem 1rem; border-radius: 4px; border: none; margin-bottom: .7rem;
			color: #fff; text-decoration: none; font-size: 1rem; font-weight: 400; }
		.provider:hover { filter: brightness(1.15); }
		.provider img { width: 1.25rem; height: 1.25rem; flex: none; }
	</style>
</head>
<body>
	<main>
		<h1>Log in</h1>
		<p>${message}</p>
		${buttons}
	</main>
</body>
</html>`;
}

/**
 * Generic oidc-provider adapter backed by the local sqlite database. Token,
 * grant, session and interaction payloads are opaque JSON blobs; the provider
 * handles expiry and consumption itself inside those payloads.
 */
function makeAdapter(localDB: LocalDB): new (name: string) => Adapter {
	return class SQLiteAdapter implements Adapter {
		public readonly name: string;

		constructor(name: string) {
			this.name = name;
		}

		async upsert(id: string, payload: AdapterPayload, expiresIn: number): Promise<void> {
			const expiresAt = expiresIn ? Date.now() + expiresIn * 1000 : undefined;
			await localDB.db
				.insertInto("oidc_tokens")
				.values({
					id,
					grant_id: payload.grantId ?? null,
					payload: JSON.stringify({ payload, expiresAt }),
				})
				.onConflict(oc => oc
					.column("id")
					.doUpdateSet({
						grant_id: eb => eb.ref("excluded.grant_id"),
						payload: eb => eb.ref("excluded.payload"),
					})
				)
				.execute();
			// sessions carry a uid that interactions and tokens resolve back through
			if (typeof payload.uid === "string") {
				await localDB.db
					.insertInto("oidc_uid_index")
					.values({
						id,
						uid: payload.uid,
					})
					.onConflict(oc => oc
						.column("uid")
						.doUpdateSet({
							id: eb => eb.ref("excluded.id"),
						})
					)
					.execute();
			}
		}

		async find(id: string): Promise<AdapterPayload | undefined> {
			const row = await localDB.db.selectFrom("oidc_tokens").select("payload").where("id", "=", id).executeTakeFirst();
			if (!row) return undefined;
			const { payload, expiresAt } = JSON.parse(row.payload) as {
				payload: AdapterPayload;
				expiresAt?: number;
			};
			if (expiresAt && expiresAt < Date.now()) return undefined;
			return payload;
		}

		async destroy(id: string): Promise<void> {
			await localDB.db.deleteFrom("oidc_uid_index").where("id", "=", id).execute();
			await localDB.db.deleteFrom("oidc_tokens").where("id", "=", id).execute();
		}

		async consume(id: string): Promise<void> {
			const row = await localDB.db.selectFrom("oidc_tokens").select("payload").where("id", "=", id).limit(1).executeTakeFirst();
			if (!row) return;
			const stored = JSON.parse(row.payload) as {
				payload: AdapterPayload;
				expiresAt?: number;
			};
			stored.payload.consumed = Math.floor(Date.now() / 1000);
			await localDB.db.updateTable("oidc_tokens").set("payload", JSON.stringify(stored)).where("id", "=", id).execute();
		}

		async findByUid(uid: string): Promise<AdapterPayload | undefined> {
			const row = await localDB.db.selectFrom("oidc_uid_index").select("id").where("uid", "=", uid).limit(1).executeTakeFirst();
			return row ? this.find(row.id) : undefined;
		}

		async revokeByGrantId(grantId: string): Promise<void> {
			await localDB.db.deleteFrom("oidc_tokens").where("grant_id", "=", grantId).execute();
		}

		async findByUserCode(): Promise<AdapterPayload | undefined> {
			return undefined; // device flow is not enabled
		}
	};
}

export default function OIDCProvider(container: Container) {
	return new OIDC(container);
}

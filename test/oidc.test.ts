import crypto from "node:crypto";

import { Container } from "#/app/Container.ts";
import type { App } from "#/app/index.ts";
import { Service } from "#/app/Service.ts";
import OIDCProvider from "#/app/services/OIDC.ts";
import LocalDBProvider, { type LocalDatabase } from "#/app/services/sql/LocalDB.ts";
import WebAppProvider from "#/app/services/webapp/index.ts";
import { encrypt } from "#/app/services/webapp/secretBox.ts";
import type { Accounts } from "../app/services/Accounts.ts";
import { DBService } from "../app/services/sql/DBService.ts";

import OIDCConfig from "#config/oidc.json" with { type: "json" };
import WebAppConfig from "#config/webapp.json" with { type: "json" };

/**
 * Local integration test for the OIDC provider. Boots ONLY the services it
 * needs (SQL, WebApp, a fake Accounts, OIDC) into a standalone Container, so
 * nothing touches Discord, gamebridge or GitHub. Run with:
 *
 *   npm run test:dist:oidc
 *
 * Which drives a real authorization-code flow over HTTP against the local
 * webapp, using a forged session cookie (the same AES-GCM one the site sets).
 */

// Keep the run isolated: in-memory sqlite db, localhost issuer, random cookie key.
process.env.METACONCORD_DB_PATH = ":memory:";
const PORT = 8680;
(WebAppConfig as { port: number }).port = PORT;
// issuer on the (sub)domain root, endpoints at /oauth/* (what Fluxer's SSO
// expects); prod issuer is https://metaconcord.metastruct.net
OIDCConfig.issuer = `http://localhost:${PORT}`;
OIDCConfig.cookieKeys = process.env.OIDC_TEST_COOKIE_KEY ?? crypto.randomBytes(32).toString("hex");

// a client of a site about players: no email, but it needs to know the Steam account
const steamClient = {
	...OIDCConfig.clients[0],
	client_id: "steamsite",
	client_secret: crypto.randomBytes(24).toString("hex"),
	redirect_uris: ["https://steamsite.example/callback"],
	scope: "openid profile steam",
};
OIDCConfig.clients.push(steamClient);

const accountsStore = new Map(
	[1, 2].map(id => [
		id,
		{
			id,
			displayName: `Test User ${id}`,
			roles: ["developer"],
			sessionVersion: 1,
			// account 1 has a verified email, account 2 has none (unverified
			// Discord email, GitHub link predates email capture) and must get the
			// "needs a verified email" picker instead of a code the client rejects.
			links: [
				{
					provider: "discord",
					providerId: `9000${id}`,
					name: `disc${id}`,
					email: `user${id}@example.com`,
					emailVerified: id === 1,
				},
				{ provider: "github", providerId: String(1000 + id), name: `user${id}` },
			],
		},
	])
);
accountsStore.set(3, {
	id: 3,
	displayName: "Steam User",
	roles: [],
	sessionVersion: 1,
	links: [
		{
			provider: "steam",
			providerId: "76561197960265728",
			name: "steamer",
			avatar: "https://avatars.example/3.jpg",
			source: "openid",
		},
	],
} as never);
// imported links were never proven, so they must not count
accountsStore.set(4, {
	id: 4,
	displayName: "Imported User",
	roles: [],
	sessionVersion: 1,
	links: [
		{ provider: "discord", providerId: "90004", name: "disc4", source: "oauth" },
		{ provider: "steam", providerId: "76561197960265729", name: "maybe", source: "import" },
	],
} as never);

class FakeAccounts extends Service.withoutDependencies {
	override readonly name = "Accounts";
	async get(id: number) {
		return accountsStore.get(id);
	}
}

// This is required because Container expects there to be a RemoteDB
// for Accounts, even if we register the fake Accounts service that
// doesn't actually use it.
class FakeRemoteDB extends DBService<never> {
	override readonly name = "RemoteDB";
	public async query() { return []; }
	get db(): never { throw new Error("Method not implemented."); }
}

const container = new Container({} as App, [
	LocalDBProvider,
	(container: Container) => new FakeRemoteDB(container),
	WebAppProvider,
	(container: Container) => new FakeAccounts(container) as unknown as Accounts,
	OIDCProvider,
]);

const SESSION_COOKIE = "mcSession";
const sessionCookie = (accountId: number): string => {
	const account = accountsStore.get(accountId);
	const value = encrypt({
		accountId,
		version: account?.sessionVersion ?? 1,
		expiresAt: Date.now() + 60_000,
	});
	return `${SESSION_COOKIE}=${value}`;
};

/** Forges a provider session naming a (possibly deleted) account. */
const providerSession = async (db: LocalDatabase, accountId: number, value: string): Promise<void> => {
	await db
		.insertInto("oidc_tokens")
		.values({
			id: value,
			grant_id: null,
			payload: JSON.stringify({
				payload: {
					// jti must match the row id, like a provider-saved session: without
					// it the model fabricates a new id and the reset lands on another row
					jti: value,
					iat: Math.floor(Date.now() / 1000),
					exp: Math.floor(Date.now() / 1000) + 3600,
					authorizations: {},
					accountId: String(accountId),
					uid: `uid-${accountId}`,
				},
			}),
		})
		.execute();
};

const client = { ...OIDCConfig.clients[0] };
if (!client.client_secret) {
	// oidc-provider requires confidential clients to have a secret
	client.client_secret = crypto.randomBytes(24).toString("hex");
	OIDCConfig.clients[0].client_secret = client.client_secret;
}
const redirectUri = client.redirect_uris[0];

/** GET with a cookie jar that picks up Set-Cookie along the way. */
async function getWithCookies(url: URL | string, cookie?: string): Promise<Response> {
	const jar = new Map<string, string>();
	if (cookie)
		for (const part of cookie.split("; ")) jar.set(part.slice(0, part.indexOf("=")), part);
	let current = new URL(url);
	for (let hops = 0; hops < 10; hops++) {
		const res = await fetch(current, {
			redirect: "manual",
			headers: { cookie: jar.values().toArray().join("; ") },
		});
		for (const set of res.headers.getSetCookie()) {
			const [pair] = set.split(";", 1);
			const [name, value] = pair.split("=", 2);
			// like a browser: a Set-Cookie with an empty value expires the cookie
			if (value === "") jar.delete(name);
			else jar.set(name, `${name}=${value}`);
		}
		const location = res.headers.get("location");
		if (!location || res.status >= 400) return res;
		const next = new URL(location, current);
		if (next.origin !== new URL(OIDCConfig.issuer).origin) return res;
		current = next;
	}
	throw new Error("too many redirects");
}

async function followToCode(authUrl: URL, cookie?: string): Promise<URL> {
	let url = new URL(authUrl);
	const jar = new Map<string, string>();
	if (cookie)
		for (const part of cookie.split("; ")) jar.set(part.slice(0, part.indexOf("=")), part);
	for (let hops = 0; hops < 10; hops++) {
		const res = await fetch(url, {
			redirect: "manual",
			headers: { cookie: jar.values().toArray().join("; ") },
		});
		// carry oidc-provider's interaction cookies through the hops
		for (const set of res.headers.getSetCookie()) {
			const [pair] = set.split(";", 1);
			const [name, value] = pair.split("=", 2);
			// like a browser: a Set-Cookie with an empty value expires the cookie
			if (value === "") jar.delete(name);
			else jar.set(name, `${name}=${value}`);
		}
		const location = res.headers.get("location");
		if (!location)
			throw new Error(`expected redirect at ${url}, got ${res.status}: ${await res.text()}`);
		url = new URL(location, url);
		if (url.origin === new URL(redirectUri).origin) return url;
	}
	throw new Error("too many redirects");
}

async function main(): Promise<void> {
	for (const provider of container.getProviders()) {
		container.addService(provider(container));
	}
	await container.initServices();
	const localDB = container.getService("LocalDB").db;

	let failures = 0;
	const check = (name: string, ok: boolean, detail = "") => {
		console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
		if (!ok) failures++;
	};

	try {
		// 1. discovery
		const discovery = await (
			await fetch(`${OIDCConfig.issuer}/.well-known/openid-configuration`)
		).json();
		check(
			"discovery has Fluxer endpoints",
			discovery.authorization_endpoint === `${OIDCConfig.issuer}/oauth/authorize` &&
				discovery.token_endpoint === `${OIDCConfig.issuer}/oauth/token` &&
				discovery.userinfo_endpoint === `${OIDCConfig.issuer}/oauth/userinfo`
		);

		// 2. no session -> interaction shows the provider picker (the website's
		// /login page rendered inline, pointing back at the interaction)
		const authUrl = new URL(discovery.authorization_endpoint);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("client_id", client.client_id);
		authUrl.searchParams.set("redirect_uri", redirectUri);
		// mirror Fluxer's default SSO scope (openid email profile)
		authUrl.searchParams.set("scope", "openid email profile");
		authUrl.searchParams.set("state", "st123");
		authUrl.searchParams.set("nonce", "no456");
		const loggedOut = await getWithCookies(authUrl);
		const pickerHtml = await loggedOut.text();
		const pickerLinks = pickerHtml.matchAll(/href="([^"]+)"/g).map(m => m[1]).toArray();
		check(
			"no session shows provider picker",
			(loggedOut.headers.get("content-type") ?? "").includes("text/html") &&
				["discord", "github"].every(provider =>
					pickerLinks.some(
						href =>
							href.startsWith(`/auth/${provider}?redirect=`) &&
							href.includes("target=self")
					)
				) &&
				["steam", "gitlab"].every(provider =>
					pickerLinks.every(href => !href.includes(`/auth/${provider}?`))
				)
		);

		// 3. with a session cookie the whole flow resolves to a code
		const back = await followToCode(authUrl, sessionCookie(1));
		const code = back.searchParams.get("code");
		check("authorization code issued", !!code, back.searchParams.get("error") ?? "");

		// 4. code exchange -> id_token with the account's claims
		const tokenRes = await fetch(discovery.token_endpoint, {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				authorization: `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`,
			},
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code: code!,
				redirect_uri: redirectUri,
			}),
		});
		const tokens = (await tokenRes.json()) as {
			id_token?: string;
			access_token?: string;
			error?: string;
		};
		const idClaims = tokens.id_token
			? (JSON.parse(Buffer.from(tokens.id_token.split(".", 2)[1], "base64url").toString()) as {
				sub: string;
			})
			: undefined;
		check("id_token subject", idClaims?.sub === "1", JSON.stringify(idClaims ?? tokens));

		// 4b. profile claims live on userinfo (conformIdTokenClaims keeps them out
		// of the id_token for code flow). Fluxer's SSO requires email +
		// email_verified:true and reads `name` for display/username derivation.
		const userinfo = (await (
			await fetch(`${OIDCConfig.issuer}/oauth/userinfo`, {
				headers: { authorization: `Bearer ${tokens.access_token}` },
			})
		).json()) as {
			sub?: string;
			name?: string;
			displayName?: string;
			preferred_username?: string;
			email?: string;
			email_verified?: boolean;
			roles?: string[];
			error?: string;
		};
		check(
			"fluxer-required claims",
			userinfo.sub === "1" &&
				userinfo.name === "Test User 1" &&
				userinfo.preferred_username === "Test User 1" &&
				// verified Discord email wins over the GitHub noreply fallback
				userinfo.email === "user1@example.com" &&
				!!userinfo.email_verified &&
				!!userinfo.roles?.length,
			JSON.stringify(userinfo)
		);

		// 4a. authorization codes are single-use: replaying one must fail and
		// revoke the grant (this is what Adapter.consume persists for)
		const replayRes = await fetch(discovery.token_endpoint, {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				authorization: `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`,
			},
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code: code!,
				redirect_uri: redirectUri,
			}),
		});
		const replay = (await replayRes.json()) as { error?: string; error_description?: string };
		check("code replay rejected", replay.error === "invalid_grant", JSON.stringify(replay));

		// 5. adapter round trip: the interaction and grant landed in sqlite
		const rows = await localDB.selectFrom("oidc_tokens").select("id").execute();

		check("adapter persisted state", rows.length >= 2, `${rows.length} rows`);

		// 6. an account without a verified email gets the "needs email" picker
		// instead of a code the client would reject
		const needsEmailRes = await getWithCookies(authUrl, sessionCookie(2));
		const needsEmailHtml = await needsEmailRes.text();
		check(
			"session without verified email shows picker",
			needsEmailHtml.includes("needs a login with a verified email") &&
				needsEmailHtml.includes("Continue with Discord")
		);

		// 7. a provider session naming a deleted account must not crash
		// /oauth/authorize with a 500, and the same browser (cookie jar) must be
		// able to log in again right after: findAccount resets the stale session
		// to logged-out instead of destroying it, so its uid survives and the
		// resume-time "authentication session mismatch" never happens
		const staleUid = `stale-${Date.now()}`;
		await providerSession(localDB, 999, staleUid);
		const { default: KeyGrip } = await import("keygrip");
		const keys = new KeyGrip([OIDCConfig.cookieKeys]);
		const staleCookies = new Map<string, string>([
			["_session", `_session=${staleUid}`],
			["_session.sig", `_session.sig=${keys.sign(`_session=${staleUid}`)}`],
		]);
		const staleRes = await fetch(authUrl, {
			redirect: "manual",
			headers: { cookie: staleCookies.values().toArray().join("; ") },
		});
		const staleLocation = new URL(staleRes.headers.get("location") ?? "", authUrl);
		check(
			"deleted account session gets a clean error, not a 500",
			staleRes.status < 500 &&
				staleLocation.searchParams.get("error") === "invalid_request" &&
				staleLocation.searchParams.get("error_description") === "account no longer exists",
			`status ${staleRes.status}`
		);

		// 7b. same browser, session now logged out: the flow resolves to a code
		// like any fresh login (this is what regressed with a destroy()-based fix)
		const recovered = await followToCode(
			authUrl,
			[...staleCookies.values(), sessionCookie(1)].join("; ")
		);
		check(
			"login works after stale session recovery",
			!!recovered.searchParams.get("code") && !recovered.searchParams.get("error"),
			recovered.searchParams.get("error_description") ?? ""
		);

		// 8. a stale _session cookie shadowing the current one (host-only leftover,
		// row long gone) used to fail every flow with "authentication session
		// mismatch". The scrub middleware must clear it and restart instead.
		const shadowed = await getWithCookies(
			authUrl,
			`${sessionCookie(1)}; _session=dead-session; _session.sig=not-a-valid-signature`
		);
		const shadowedLocation = shadowed.headers.get("location") ?? "";
		check(
			"shadowed stale session cookie gets scrubbed and the login completes",
			shadowedLocation.startsWith(redirectUri) &&
				!!new URL(shadowedLocation).searchParams.get("code"),
			`status ${shadowed.status}: ${shadowedLocation}`
		);

		// 9. the steam scope
		const steamAuthUrl = new URL(authUrl);
		steamAuthUrl.searchParams.set("client_id", steamClient.client_id);
		steamAuthUrl.searchParams.set("redirect_uri", steamClient.redirect_uris[0]);
		steamAuthUrl.searchParams.set("scope", steamClient.scope);
		const pickerOf = async (accountId?: number) => {
			const res = await getWithCookies(
				steamAuthUrl,
				accountId === undefined ? undefined : sessionCookie(accountId)
			);
			const html = res.headers.get("location") ? "" : await res.text();
			return {
				html,
				providers: html.matchAll(/href="\/auth\/(\w+)\?/g).map(m => m[1]).toArray().join(","),
			};
		};
		const steamLoggedOut = await pickerOf();
		check("steam site offers a Steam login", steamLoggedOut.providers === "steam", steamLoggedOut.providers);
		const steamUnlinked = await pickerOf(1);
		check(
			"account without Steam is asked to link it",
			steamUnlinked.providers === "steam" && steamUnlinked.html.includes("You are logged in")
		);
		const steamImported = await pickerOf(4);
		check("imported Steam link doesn't count", steamImported.providers === "steam");

		const steamBack = await getWithCookies(steamAuthUrl, sessionCookie(3));
		const steamCode = new URL(
			steamBack.headers.get("location") ?? "about:blank"
		).searchParams.get("code");
		const steamTokens = (await (
			await fetch(discovery.token_endpoint, {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					authorization: `Basic ${Buffer.from(`${steamClient.client_id}:${steamClient.client_secret}`).toString("base64")}`,
				},
				body: new URLSearchParams({
					grant_type: "authorization_code",
					code: steamCode ?? "",
					redirect_uri: steamClient.redirect_uris[0],
				}),
			})
		).json()) as { access_token?: string };
		const steamInfo = (await (
			await fetch(`${OIDCConfig.issuer}/oauth/userinfo`, {
				headers: { authorization: `Bearer ${steamTokens.access_token}` },
			})
		).json()) as { steamid?: string; steam_avatar?: string; email?: string };
		check(
			"steam claims",
			steamInfo.steamid === "76561197960265728" &&
				steamInfo.steam_avatar === "https://avatars.example/3.jpg" &&
				steamInfo.email === undefined,
			JSON.stringify(steamInfo)
		);
		check(
			"no steam claims without the scope",
			!("steamid" in userinfo) && !("steam_avatar" in userinfo)
		);
		const scopeRes = await getWithCookies(
			new URL(authUrl.href.replace("openid+email+profile", "openid+steam")),
			sessionCookie(1)
		);
		check(
			"a client can't ask for steam when its config doesn't allow it",
			new URL(scopeRes.headers.get("location") ?? "about:blank").searchParams.get("error") ===
				"invalid_scope",
			scopeRes.headers.get("location") ?? String(scopeRes.status)
		);
	} finally {
		await localDB.destroy();
		container.getService("WebApp").http.close();
	}

	if (failures > 0) {
		console.error(`${failures} check(s) failed`);
		process.exitCode = 1;
	} else {
		console.log("all OIDC checks passed");
	}
}

await main();

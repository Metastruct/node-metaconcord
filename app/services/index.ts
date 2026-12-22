import { hasOwnKey, valuesOf } from "#utils";
import type { Dependencies, Service } from "../Service.ts";
import AccountsProvider, { type Accounts } from "./Accounts.ts";
import AddonsProvider, { type Addons } from "./addons/index.ts";
import BanProvider, { type Bans } from "./Bans.ts";
import CrosschatProvider, { type Crosschat } from "./crosschat/index.ts";
import DataProvider, { type Data } from "./Data.ts";
import DiscordBotProvider, { type DiscordBot } from "./discord/index.ts";
import DiscordMetadataProvider, { type DiscordMetadata } from "./DiscordMetadata.ts";
import FluxerProvider, { type Fluxer } from "./fluxer/index.ts";
import GameBridgeProvider, { type GameBridge } from "./gamebridge/index.ts";
import GithubProvider, { type Github } from "./Github.ts";
import GitlabProvider, { type Gitlab } from "./Gitlab.ts";
import MarkovProvider, { type Markov } from "./Markov.ts";
import MotdProvider, { type Motd } from "./Motd.ts";
import OIDCProvider, { type OIDC } from "./OIDC.ts";
import ResoniteProvider, { type Resonite } from "./Resonite.ts";
import LocalDBProvider, { type LocalDB } from "./sql/LocalDB.ts";
import RemoteDBProvider, { type RemoteDB } from "./sql/RemoteDB.ts";
import StarboardProvider, { type Starboard } from "./Starboard.ts";
import SteamProvider, { type Steam } from "./Steam.ts";
import type { ServiceName, ServiceProvider } from "./types.ts";
import WebAppProvider, { type WebApp } from "./webapp/index.ts";

/**
 * Service groups, ordered so every service comes after its hard requirements.
 * A run enables a subset of these (see selectServices) and production uses all.
 */
const SERVICE_GROUPS = {
	infra: {
		LocalDB: LocalDBProvider,
		RemoteDB: RemoteDBProvider,
		Data: DataProvider,
		Bans: BanProvider,
	},
	web: {
		WebApp: WebAppProvider,
		Accounts: AccountsProvider,
		OIDC: OIDCProvider,
	},
	integrations: {
		GameBridge: GameBridgeProvider,
		Github: GithubProvider,
		Gitlab: GitlabProvider,
		Steam: SteamProvider,
		Resonite: ResoniteProvider,
		Addons: AddonsProvider,
		DiscordBot: DiscordBotProvider,
		Crosschat: CrosschatProvider,
		Fluxer: FluxerProvider,
		Markov: MarkovProvider,
		Motd: MotdProvider,
		Starboard: StarboardProvider,
		DiscordMetadata: DiscordMetadataProvider,
	},
} as const satisfies Record<string, Record<string, ServiceProvider>>;

export type ServiceGroup = keyof typeof SERVICE_GROUPS;

const ALL: ReadonlyMap<string, ServiceProvider> = new Map(Object.values(SERVICE_GROUPS).flatMap(e => Object.entries(e)));

/**
 * Picks providers from a comma separated list of group names and/or service
 * names ("infra,web,DiscordBot"), keeping canonical boot order. Undefined
 * means everything (production).
 */
export const selectServices = (spec: string | undefined): ServiceProvider[] => {
	if (!spec) return ALL.values().toArray();

	const queried = new Set<string>(
		spec
			.split(",")
			.map(s => s.trim())
			.filter(s => s && s !== "none")
	);

	const resolved = new Set<ServiceProvider>();
	const unmatched = new Set<string>();

	for (const query of queried) {
		if (hasOwnKey(SERVICE_GROUPS, query)) {
			for (const entry of valuesOf(SERVICE_GROUPS[query]))
				resolved.add(entry);
		} else {
			const serviceProvider = ALL.get(query);
			if (serviceProvider)
				resolved.add(serviceProvider);
			else
				unmatched.add(query);
		}
	}

	if (unmatched.size > 0)
		throw new Error(`unknown services in METACONCORD_SERVICES: ${Array.from(unmatched).join(", ")}`);

	return Array.from(resolved);
};

type DefineServiceMap<T extends Record<ServiceName, Service<Dependencies>>
	& Record<Exclude<keyof T, ServiceName>, never>> = T;

export type ServiceMap = DefineServiceMap<{
	Accounts: Accounts;
	Addons: Addons;
	Bans: Bans;
	Data: Data;
	DiscordBot: DiscordBot;
	DiscordMetadata: DiscordMetadata;
	Crosschat: Crosschat;
	Fluxer: Fluxer;
	GameBridge: GameBridge;
	Github: Github;
	Gitlab: Gitlab;
	Markov: Markov;
	Motd: Motd;
	OIDC: OIDC;
	Resonite: Resonite;
	LocalDB: LocalDB;
	RemoteDB: RemoteDB;
	Starboard: Starboard;
	Steam: Steam;
	WebApp: WebApp;
}>;

export { Accounts } from "./Accounts.ts";
export { Addons } from "./addons/index.ts";
export { Bans } from "./Bans.ts";
export { Data } from "./Data.ts";
export { DiscordBot } from "./discord/index.ts";
export { DiscordMetadata } from "./DiscordMetadata.ts";
export { Crosschat } from "./crosschat/index.ts";
export { Fluxer } from "./fluxer/index.ts";
export { GameBridge } from "./gamebridge/index.ts";
export { Github } from "./Github.ts";
export { Gitlab } from "./Gitlab.ts";
export { Markov } from "./Markov.ts";
export { Motd } from "./Motd.ts";
export { OIDC } from "./OIDC.ts";
export { Resonite } from "./Resonite.ts";
export { LocalDB } from "./sql/LocalDB.ts";
export { RemoteDB } from "./sql/RemoteDB.ts";
export { Steam } from "./Steam.ts";
export { WebApp } from "./webapp/index.ts";


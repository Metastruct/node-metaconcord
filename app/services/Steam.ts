import axios from "axios";
import qs from "qs";
import SteamID from "steamid";

import { logger } from "#lib/logger";
import type { Container } from "../Container.ts";
import { Service } from "../Service.ts";

import apikeys from "#config/apikeys.json" with { type: "json" };

const log = logger(import.meta);

export type PlayerSummary = {
	avatar: string;
	avatarfull: string;
	avatarhash: string;
	avatarmedium: string;
	communityvisiblitystate: number;
	steamid: string;
	profileurl: string;
	created?: number;
	lastlogoff?: number;
	nickname: string;
	realname?: string;
	primaryclanid?: string;
	personastate: number;
	personaname: string;
	personastateflags?: number;
	commentpermission?: number;
	loccountrycode?: string;
	locstatecode?: string;
	loccityid?: number;
	gameserverid?: string;
	gameserversteamid?: string;
	gameextrainfo?: string;
	gameid?: string;
	timecreated: number;
};

type GetPublishedFileDetails = {
	publishedfileid: string;
	result: number;
	creator: string; // steamid
	creator_app_id: number;
	consumer_app_id: number;
	filename: string;
	file_size: string; // in bytes I guess
	file_url: string;
	hcontent_file: string;
	preview_url: string;
	hcontent_preview: string;
	title: string;
	description: string;
	time_created: number;
	time_updated: number;
	visibility: number;
	banned: number;
	ban_reason: string;
	subscriptions: number;
	favorited: number;
	lifetime_subscriptions: number;
	lifetime_favorited: number;
	views: number;
	tags: [{ tag: string }];
};

type GetPublishedFileDetailsResponse = {
	response: {
		result: number;
		resultcount: number;
		publishedfiledetails: [GetPublishedFileDetails];
	};
};

type SummariesResponse = {
	response: { players: PlayerSummary[] };
};

type UserCache = {
	expireTime: number;
	summary?: PlayerSummary;
	/** set once a lookup has answered, so private/deleted profiles aren't refetched every call */
	fetched?: boolean;
};
const validTime = 30 * 60 * 1000;
const avatarRegExp = /<avatarFull>\s*<!\[CDATA\[\s*([^\s]*)\s*\]\]>\s*<\/avatarFull>/;

export class Steam extends Service.withoutDependencies {
	override readonly name = "Steam";

	private userCache: {
		[steamId64: string]: UserCache;
	} = {};

	async getUserSummaries(steamId64: string): Promise<PlayerSummary | undefined> {
		if (!steamId64) return;
		if (steamId64.startsWith("STEAM_")) {
			steamId64 = this.steamIDToSteamID64(steamId64);
		}
		const userCache = this.getUserCache(steamId64);
		if (!userCache.summary) {
			try {
				const summary = (
					await axios.get<SummariesResponse>(
						"https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/",
						{
							params: {
								key: apikeys.steam,
								steamids: steamId64,
							},
						}
					)
				).data.response.players[0];
				if (summary) {
					const { status } = await axios.head(summary.avatarfull);
					if (status >= 400) {
						const { data } = await axios.get(
							`https://steamcommunity.com/profiles/${steamId64}?xml=1`
						);
						const results = avatarRegExp.exec(data);
						if (results && results[1].trim().length > 0) {
							summary.avatarfull = results[1];
						}
					}
				}
				userCache.summary = summary;
			} catch {
				// do nothing
			}
		}
		return userCache.summary;
	}

	/**
	 * GetPlayerSummaries in batches of 100, keyed by steamid64.
	 * Unlike getUserSummaries this skips the per avatar HEAD check: the ban list resolves
	 * hundreds of ids at once and the website falls back to a placeholder on image error.
	 * Never throws, a Steam outage just yields fewer entries.
	 */
	async getUserSummariesBulk(steamIds: string[]): Promise<Record<string, PlayerSummary>> {
		const wanted = new Set<string>();
		for (const id of steamIds) {
			if (!id) continue;
			try {
				wanted.add(this.steamIDToSteamID64(id));
			} catch {
				// bannersid is often "Discord (name|<@id>)" rather than a steamid
			}
		}

		const out: Record<string, PlayerSummary> = {};
		const misses: string[] = [];
		const now = Date.now();
		for (const id of wanted) {
			// read the cache directly, getUserCache would refresh expireTime as a side effect
			const cached = this.userCache[id];
			if (cached && cached.expireTime > now && cached.fetched) {
				if (cached.summary) out[id] = cached.summary;
			} else {
				misses.push(id);
			}
		}

		const chunks: string[][] = [];
		for (let i = 0; i < misses.length; i += 100) chunks.push(misses.slice(i, i + 100));

		await Promise.all(
			chunks.map(async chunk => {
				try {
					const { data } = await axios.get<SummariesResponse>(
						"https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/",
						{ params: { key: apikeys.steam, steamids: chunk.join(",") } }
					);
					for (const summary of data.response.players ?? []) {
						out[summary.steamid] = summary;
					}
				} catch (error) {
					log.warn(error, "bulk steam summaries request failed");
				}
			})
		);

		// cache hits and misses alike, an id with no summary is a private or deleted profile
		for (const id of misses) {
			this.userCache[id] = {
				expireTime: now + validTime,
				summary: out[id],
				fetched: true,
			};
		}

		return out;
	}

	async getPublishedFileDetails(ids: string[]) {
		const query = {
			publishedfileids: ids,
			itemcount: ids.length,
			key: apikeys.steam,
		};
		return (
			await axios
				.post<GetPublishedFileDetailsResponse>(
					"https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/",
					qs.stringify(query)
				)
				.catch(() => {
					return { data: undefined };
				})
		).data?.response;
	}

	async getUserAvatar(steamId64: string): Promise<string | undefined> {
		return this.getUserSummaries(steamId64)
			.then(summary => summary?.avatarfull)
			.catch(() => undefined);
	}

	private getUserCache(steamId64: string): UserCache {
		if (!this.userCache[steamId64] || this.userCache[steamId64].expireTime < Date.now()) {
			this.userCache[steamId64] = {
				expireTime: Date.now() + validTime,
			};
		}
		return this.userCache[steamId64];
	}

	public steamIDToSteamID64(steamid: string): string {
		return new SteamID(steamid).getSteamID64();
	}

	public accountIDToSteamID(accountid: number): string {
		return SteamID.fromIndividualAccountID(accountid).getSteam2RenderedID();
	}
}

export default function SteamProvider(container: Container) {
	return new Steam(container);
}

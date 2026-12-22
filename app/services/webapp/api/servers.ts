import { promises as dns } from "node:dns";
import path from "node:path";

import type { Player } from "#/app/services/gamebridge/GameConnection.ts";
import { GameStateNameById } from "#/app/services/gamebridge/games/ss13/topics.ts";
import type { WebApp } from "#/app/services/webapp/index.ts";

import ss13Config from "#config/ss13.json" with { type: "json" };
import vrchatConfig from "#config/vrchat.json" with { type: "json" };

/**
 * Live server/instance list for the website, one group per game. Only games with
 * something online are included; disconnected servers are omitted.
 */
export type ServerGame = "gmod" | "minecraft" | "ss13" | "resonite" | "vrchat" | "sbox";

export interface ServerPlayer {
	id: string;
	nick: string;
	avatar?: string;
	profileUrl?: string;
	isAdmin?: boolean;
	isAfk?: boolean;
	description?: string;
	entIndex?: number;
}

export interface ServerEntry {
	id: number | string;
	key: string;
	name: string;
	map?: string;
	mode?: string;
	thumbnail?: string;
	players: ServerPlayer[];
	playerCount: number;
	maxPlayers?: number;
	upSince?: number;
	connect?: { url?: string; address?: string; port?: number; ip?: string; label?: string };
	extra?: Record<string, string>;
}

export interface GameEntry {
	game: ServerGame;
	label: string;
	kind: "server" | "instance";
	entries: ServerEntry[];
}

const GAME_LABELS: Record<ServerGame, string> = {
	gmod: "Garry's Mod",
	minecraft: "Minecraft",
	ss13: "Space Station 13",
	resonite: "Resonite",
	vrchat: "VRChat",
	sbox: "s&box",
};

const DNS_TTL = 10 * 60 * 1000;
const dnsCache = new Map<string, { ip: string; expires: number }>();

export async function resolveIp(hostname: string): Promise<string | undefined> {
	if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) return hostname;
	const cached = dnsCache.get(hostname);
	if (cached && cached.expires > Date.now()) return cached.ip;
	try {
		const [ip] = await dns.resolve4(hostname);
		if (ip) dnsCache.set(hostname, { ip, expires: Date.now() + DNS_TTL });
		return ip ?? cached?.ip;
	} catch {
		return cached?.ip;
	}
}

function thumbnailUrl(baseUrl: string, thumbnail?: string): string | undefined {
	if (!thumbnail) return;
	if (/^https?:\/\//.test(thumbnail)) return thumbnail;
	// local file under resources/map-thumbnails, served by resources.ts
	return `${baseUrl.replace(/\/$/, "")}/map-thumbnails/${path.basename(thumbnail)}`;
}

function basePlayer(player: Player): ServerPlayer {
	return {
		id: player.id,
		nick: player.nick,
		avatar: player.avatar || undefined,
		isAdmin: player.isAdmin || undefined,
		isAfk: player.isAfk || undefined,
		description: player.description,
	};
}

export default async function serversAPI(webApp: WebApp): Promise<void> {
	webApp.app.get("/servers", async (_, res) => {
		const bridge = webApp.tryOrFailService("GameBridge");
		const baseUrl = webApp.config.url;
		const games: GameEntry[] = [];

		// gmod
		const gmod: ServerEntry[] = [];
		for (const server of bridge.servers.gmod.values()) {
			if (server.disconnected || !server.wsConnection?.connected) continue;
			const { config } = server;
			const sandbox = server.gamemode?.folderName?.toLowerCase().includes("sandbox");
			gmod.push({
				id: config.id,
				key: `gmod-${config.id}`,
				name: config.name,
				map: server.mapName,
				mode: sandbox ? undefined : server.gamemode?.name,
				thumbnail: thumbnailUrl(baseUrl, server.status.backgroundImage),
				players: server.status.players.map(p => ({
					...basePlayer(p),
					profileUrl: /^\d+$/.test(p.id)
						? `https://steamcommunity.com/profiles/${p.id}`
						: undefined,
					entIndex: p.entIndex,
				})),
				playerCount: server.status.players.length,
				upSince: server.serverUpSince,
				connect: {
					address: config.address,
					port: config.port,
					ip: config.address ? await resolveIp(config.address) : undefined,
					label: config.label || undefined,
				},
				extra: server.hostname ? { hostname: server.hostname } : undefined,
			});
		}
		if (gmod.length > 0)
			games.push({ game: "gmod", label: GAME_LABELS.gmod, kind: "server", entries: gmod });

		// minecraft
		const minecraft: ServerEntry[] = [];
		for (const server of bridge.servers.minecraft.values()) {
			if (server.disconnected || !server.wsConnection?.connected) continue;
			const { config, lastStatus } = server;
			minecraft.push({
				id: config.id,
				key: `minecraft-${config.id}`,
				name: config.name,
				map: lastStatus?.hostname,
				thumbnail: thumbnailUrl(baseUrl, server.status.backgroundImage),
				players: server.status.players.map(p => ({
					...basePlayer(p),
					profileUrl: `https://namemc.com/profile/${p.id}`,
				})),
				playerCount: server.status.players.length,
				maxPlayers: lastStatus?.maxPlayers,
				upSince: lastStatus ? lastStatus.upSince * 1000 : undefined,
				connect: config.address ? { address: config.address } : undefined,
				extra: lastStatus?.version ? { version: lastStatus.version } : undefined,
			});
		}
		if (minecraft.length > 0) {
			games.push({
				game: "minecraft",
				label: GAME_LABELS.minecraft,
				kind: "server",
				entries: minecraft,
			});
		}

		// ss13: one instance per online TGS instance (a single connection can host several)
		const ss13: ServerEntry[] = [];
		for (const server of bridge.servers.ss13.values()) {
			const host = new URL(ss13Config.baseUrl).hostname;
			for (const [instanceId, { name, status, players, backgroundImage }] of server.instances) {
				const extra: Record<string, string> = {};
				if (status.roundId) extra.round = String(status.roundId);
				if (status.securityLevel) extra.securityLevel = status.securityLevel;
				if (status.shuttleMode) extra.shuttle = status.shuttleMode;
				ss13.push({
					id: instanceId,
					key: `ss13-${instanceId}`,
					name,
					map: status.mapName,
					mode: status.gamestate === undefined ? undefined : GameStateNameById[status.gamestate],
					thumbnail: thumbnailUrl(baseUrl, backgroundImage),
					players: players.map(basePlayer),
					playerCount: players.length,
					maxPlayers: status.popcap || undefined,
					upSince: status.launchTime
						? Date.parse(status.launchTime) || undefined
						: undefined,
					connect: status.port ? { url: `byond://${host}:${status.port}` } : undefined,
					extra: Object.keys(extra).length > 0 ? extra : undefined,
				});
			}
		}
		if (ss13.length > 0)
			games.push({ game: "ss13", label: GAME_LABELS.ss13, kind: "instance", entries: ss13 });

		// resonite: one instance per active session (a single connection can host several)
		const resonite: ServerEntry[] = [];
		for (const server of bridge.servers.resonite.values()) {
			if (server.disconnected) continue;
			for (const { session, backgroundImage, players } of server.sessions.values()) {
				if (session.hasEnded) continue;
				resonite.push({
					id: session.sessionId,
					key: `resonite-${session.sessionId}`,
					name: session.tags?.[0] ?? session.name,
					map: session.tags?.[0] ? session.name : undefined,
					mode: session.accessLevel,
					thumbnail: session.thumbnailUrl || thumbnailUrl(baseUrl, backgroundImage),
					players: players.map(p => ({
						...basePlayer(p),
						profileUrl: p.id ? `https://go.resonite.com/user/${p.id}` : undefined,
					})),
					playerCount: players.length,
					maxPlayers: session.maxUsers || undefined,
					upSince: session.sessionBeginTime
						? new Date(session.sessionBeginTime).getTime() || undefined
						: undefined,
					connect: { url: `https://go.resonite.com/session/${session.sessionId}` },
				});
			}
		}
		if (resonite.length > 0) {
			games.push({
				game: "resonite",
				label: GAME_LABELS.resonite,
				kind: "instance",
				entries: resonite,
			});
		}

		// vrchat: one entry per open group instance, or the group itself when nothing
		// is open, as long as the poll succeeded. VRChat exposes no full roster, so
		// `players` holds only the bot's friends seen in the instance; `playerCount`
		// stays the instance's real member count.
		const vrchat: ServerEntry[] = [];
		for (const server of bridge.servers.vrchat.values()) {
			if (server.disconnected || !server.lastInstances) continue;
			for (const instance of server.lastInstances) {
				const players = server.rosters.get(instance.location)?.players ?? [];
				vrchat.push({
					id: instance.instanceId,
					key: `vrchat-${instance.world.id}-${instance.instanceId}`,
					name: instance.world.name,
					thumbnail:
						instance.world.thumbnailImageUrl || instance.world.imageUrl || undefined,
					players: players.map(p => ({
						...basePlayer(p),
						profileUrl: p.id
							? `https://vrchat.com/home/user/${p.id}`
							: undefined,
					})),
					playerCount: instance.memberCount,
					maxPlayers: instance.world.capacity || undefined,
					connect: {
						url: `https://vrchat.com/home/launch?worldId=${instance.world.id}&instanceId=${instance.instanceId}`,
					},
				});
			}
			if (server.lastInstances.length === 0) {
				const group = server.group;
				vrchat.push({
					id: vrchatConfig.groupId,
					key: `vrchat-group-${vrchatConfig.groupId}`,
					name: group?.name ?? server.config.name,
					thumbnail: group?.bannerUrl || group?.iconUrl || undefined,
					players: [],
					playerCount: 0,
					extra: { status: "No instance open right now" },
					connect: { url: `https://vrchat.com/home/group/${vrchatConfig.groupId}` },
				});
			}
		}
		if (vrchat.length > 0) {
			games.push({
				game: "vrchat",
				label: GAME_LABELS.vrchat,
				kind: "instance",
				entries: vrchat,
			});
		}

		// s&box
		const sbox: ServerEntry[] = [];
		for (const server of bridge.servers.sbox.values()) {
			if (server.disconnected || !server.wsConnection?.connected) continue;
			const { config } = server;
			const sandbox = server.gamemode?.folderName?.toLowerCase().includes("sandbox");
			const extra: Record<string, string> = {};
			if (server.hostname) extra.hostname = server.hostname;
			if (server.defcon !== undefined && server.defcon !== 5)
				extra.defcon = String(server.defcon);
			sbox.push({
				id: config.id,
				key: `sbox-${config.id}`,
				name: config.name,
				map: server.mapName,
				mode: sandbox ? undefined : server.gamemode?.name,
				thumbnail: thumbnailUrl(baseUrl, server.status.backgroundImage),
				players: server.status.players.map(p => ({
					...basePlayer(p),
					profileUrl: /^\d+$/.test(p.id)
						? `https://steamcommunity.com/profiles/${p.id}`
						: undefined,
				})),
				playerCount: server.status.players.length,
				upSince: server.serverUpSince,
				connect: {
					url: server.joinLink,
					ip: (Array.isArray(config.ip) ? config.ip[0] : config.ip) || undefined,
					label: config.label || undefined,
				},
				extra: Object.keys(extra).length > 0 ? extra : undefined,
			});
		}
		if (sbox.length > 0)
			games.push({ game: "sbox", label: GAME_LABELS.sbox, kind: "server", entries: sbox });

		res.set("Cache-Control", "public, max-age=5");
		res.json({ games });
	});
}

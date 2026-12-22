import dayjs from "dayjs";
import * as Discord from "discord.js";

import type {
	default as SboxConnection,
	SboxPlayer,
} from "#/app/services/gamebridge/games/sbox/SboxConnection.ts";
import { logger } from "#lib/logger";
import { renderPlayerListImage } from "../../../renderPlayerList.ts";
import Payload from "./Payload.ts";
import type { StatusRequest } from "./structures/index.ts";
import requestSchema from "./structures/StatusRequest.json" with { type: "json" };

const log = logger(import.meta);

const BANNED_NAME_COLOR = "#FF0000";

// steam://run/<appid>//+connect%20<lobby>
const STEAM_LOBBY_RE = /^steam:\/\/run\/\d+\/\/\+connect(?:%20|\+|\s)(\d+)/;

/**
 * Fingerprint of only the state that should trigger a Discord edit - deliberately
 * excludes anything that ticks on its own (e.g. server/map uptime) so a status
 * push with nothing new to report doesn't repost the message.
 */
function buildSignature(input: {
	disconnected: boolean;
	map: string;
	gamemode: string;
	defcon: number;
	joinLink?: string;
	players: Array<{ id: string; nick: string; isAfk?: boolean }>;
}): unknown {
	return {
		...input,
		players: input.players
			.map(p => ({ id: p.id, nick: p.nick, isAfk: p.isAfk }))
			.toSorted((a, b) => a.id.localeCompare(b.id)),
	};
}

export default class StatusPayload extends Payload {
	protected static override requestSchema = requestSchema;

	static override async handle(payload: StatusRequest, server: SboxConnection): Promise<void> {
		super.handle(payload, server);

		const {
			defcon,
			hostname,
			joinLink,
			players,
			mapName,
			gamemode,
			serverUptime,
			mapUptime,
			gamemodes,
		} = payload.data;
		const { bridge, discord } = server;
		const Steam = bridge.tryOrFailService("Steam");

		const updateStatus = async () => {
			const current_defcon = defcon ?? server.defcon ?? 5;
			const current_players: SboxPlayer[] =
				players?.map(({ steamId64, ...rest }) => ({ ...rest, id: steamId64 })) ??
				server.status.players;
			const current_map = mapName ?? server.mapName ?? "unknown map";
			const current_gamemode = gamemode ??
				server.gamemode ?? { folderName: "???", name: "unknown gamemode" };
			const current_gamemodes = gamemodes ?? server.gamemodes ?? [];
			const current_serverUptime = serverUptime ?? server.serverUptime ?? 0;
			const current_mapUptime = mapUptime ?? server.mapUptime ?? 0;

			const mapChanged = server.mapName !== current_map;
			const gamemodeName = current_gamemode.name.toLowerCase();

			// Player count
			const count = current_players.length;
			let countPresent = 0;

			for (const player of current_players) {
				if (!player.isAfk) {
					countPresent++;
				}
				if (!player.avatar) {
					const avatar = await Steam.getUserAvatar(player.id);
					player.avatar = avatar ?? `https://robohash.org/${player.id}`;
				}
				if (player.isBanned) {
					player.decoration = { ...player.decoration, nameColor: BANNED_NAME_COLOR };
				}

				player.nick = player.nick.trim();
			}
			current_players.sort(function(a, b) {
				let i = 0;
				if (!a.isAdmin && b.isAdmin) i += 2;
				if (a.isAdmin && !b.isAdmin) i -= 2;
				if (a.nick.toLowerCase() > b.nick.toLowerCase()) i++;
				if (a.nick.toLowerCase() < b.nick.toLowerCase()) i--;
				return i;
			});

			// Presence
			const status: Discord.PresenceStatusData =
				current_defcon === 1 ? "dnd" : (count > 0 ? "online" : "idle");

			if (current_defcon !== 5) {
				server.setPresence(status, { afk: count === 0, state: "DEFCON " + current_defcon });
			} else if (count > 0) {
				server.setPresence(status, {
					activity: {
						name: `${count === 1 ? "a" : count} player${count === 1 ? "" : "s"}`,
						state: `on ${current_map}`,
						type: Discord.ActivityType.Watching,
					},
				});
			} else {
				server.setPresence("idle", { afk: true });
			}
			// Permanent status message
			let desc = `### ${current_map}`;

			// Player count text
			desc += `\n:busts_in_silhouette: Player${
				count === 0 || count > 1 ? "s" : ""
			}: **Active: ${countPresent} • Connected: ${count}**`;

			// Server Uptime
			const servertime = dayjs().subtract(current_serverUptime, "s").unix();

			desc += `\n:repeat: Last Update: <t:${dayjs().unix()}:R>`;
			desc += `\n:file_cabinet: Server up since: <t:${servertime}:R>`;
			if (current_defcon && current_defcon !== 5)
				desc += `\n<a:ALERTA:843518761160015933> \`DEFCON ${current_defcon}${
					current_defcon === 1 ? " (Restricted Access)" : ""
				}\` <a:ALERTA:843518761160015933>`;

			let playerListImage: Buffer | undefined;
			if (count > 0) {
				try {
					playerListImage = await renderPlayerListImage(current_players, server.status.backgroundImage ?? server.backgroundImage);
					server.playerListImage = playerListImage;
				} catch (error) {
					log.warn(error, "failed to render sbox player list");
					playerListImage = server.playerListImage;
				}
			}

			let backgroundImage: string | undefined = mapChanged
				? undefined
				: server.status.backgroundImage;
			if (!backgroundImage) {
				// no map-specific image found - fall back to the connection's
				// configured background image (randomly picked once per connect)
				backgroundImage ??= server.backgroundImage;
			}

			if (server.disconnected) {
				desc = `⚠️ **Server disconnected** info may be outdated\n${desc}`;
			}

			const container = new Discord.ContainerBuilder();

			if (backgroundImage) {
				container.addSectionComponents(section =>
					section
						.addTextDisplayComponents(text => text.setContent(desc))
						.setThumbnailAccessory(accessory =>
							accessory.setURL("attachment://background.png").setDescription(current_map)
						)
				);
			} else {
				container.addTextDisplayComponents(text => text.setContent(desc));
			}

			const currentJoinLink = joinLink ?? server.joinLink;
			const joinLobby = currentJoinLink
				? STEAM_LOBBY_RE.exec(currentJoinLink)?.[1]
				: undefined;

			container.addSeparatorComponents(sep => sep);

			if (playerListImage) {
				container.addMediaGalleryComponents(gallery =>
					gallery.addItems(item => item.setURL("attachment://players.png"))
				);
				if (joinLobby) container.addSeparatorComponents(sep => sep);
			}

			if (joinLobby) {
				container.addActionRowComponents(row =>
					row.setComponents(
						new Discord.ButtonBuilder()
							.setStyle(Discord.ButtonStyle.Link)
							.setLabel("Connect")
							.setURL(`https://metastruct.net/join/sbox/${joinLobby}`)
					)
				);
			}

			// footer
			container.addSeparatorComponents(sep => sep);
			container.addTextDisplayComponents(text => text.setContent(`-# ${gamemodeName}`));

			// banner
			if (backgroundImage && server.discordBanner !== backgroundImage) {
				server.changeBanner(backgroundImage);
			}

			// Server status metadata
			server.defcon = current_defcon;
			server.gamemode = current_gamemode;
			server.gamemodes = current_gamemodes;
			server.mapName = current_map;
			server.mapUptime = current_mapUptime;
			if (serverUptime !== undefined) {
				server.serverUpSince = Date.now() - serverUptime * 1000;
			}
			server.serverUptime = current_serverUptime;
			if (hostname) server.hostname = hostname;
			server.joinLink = currentJoinLink;
			server.status.backgroundImage = backgroundImage;
			server.status.players = current_players;

			const attachments: Discord.AttachmentBuilder[] = [];
			if (backgroundImage) {
				attachments.push(
					new Discord.AttachmentBuilder(backgroundImage, { name: "background.png" })
				);
			}
			if (playerListImage) {
				attachments.push(
					new Discord.AttachmentBuilder(playerListImage, { name: "players.png" })
				);
			}

			await server.postOrEditStatusMessage(
				[container],
				attachments,
				buildSignature({
					disconnected: server.disconnected,
					map: current_map,
					gamemode: gamemodeName,
					defcon: current_defcon,
					joinLink: server.joinLink,
					players: current_players,
				})
			);
		};

		if (discord.ready) {
			try {
				await updateStatus();
			} catch (error) {
				log.error(error);
			}
		}
	}
}

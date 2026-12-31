import * as Discord from "discord.js";
import SteamID from "steamid";

import type GmodConnection from "#/app/services/gamebridge/games/gmod/GmodConnection.ts";
import type { PlayerSummary } from "#/app/services/Steam.ts";
import { logger } from "#lib/logger";
import { f } from "#utils";
import { actorLabel, parseBanActor } from "../banActor.ts";
import { openNotificationThread } from "./notificationThread.ts";
import Payload from "./Payload.ts";
import type { UnbanRequest } from "./structures/index.ts";
import requestSchema from "./structures/UnbanRequest.json" with { type: "json" };

export default class UnbanPayload extends Payload {
	protected static override requestSchema = requestSchema;

	static override async handle(payload: UnbanRequest, server: GmodConnection): Promise<void> {
		super.handle(payload, server);

		const { player, banned, banReason, unbanReason, banTime } = payload.data;
		const { bridge, discord } = server;

		if (!discord.ready) return;

		const guild = discord.guilds.cache.get(discord.config.bot.primaryGuildId);
		if (!guild) return;

		const notificationsChannel = await openNotificationThread(
			discord,
			discord.config.threads["bans/unbans"]
		);

		const steam = bridge.tryOrFailService("Steam");
		let steamId64 = "";
		let bannerName = "";
		let avatar = "";
		try {
			steamId64 = new SteamID(player.steamId).getSteamID64();
			const summary: PlayerSummary | undefined = await steam.getUserSummaries(steamId64);
			if (summary) {
				bannerName = summary.personaname;
				avatar = summary.avatarfull;
			}
		} catch {
			bannerName = player.steamId;
		}

		const bannedSteamId64 = new SteamID(banned.steamId).getSteamID64();
		const bannedAvatar = await steam.getUserAvatar(bannedSteamId64);
		const unixTime = Math.trunc(Number(banTime));
		if (!unixTime || Number.isNaN(unixTime))
			throw new Error(`ban time is not a number? Supplied time: ${banTime}`);

		const embed = new Discord.EmbedBuilder();
		if (avatar) {
			embed.setAuthor({
				name: `${player.nick} unbanned a player`,
				iconURL: avatar,
				url: `https://steamcommunity.com/profiles/${steamId64}`,
			});
		} else {
			const actor = parseBanActor(player.steamId);
			embed.setTitle(`${actor ? actorLabel(actor) : bannerName} unbanned a player`);
			if (actor?.kind === "discord" && actor.mention) {
				embed.addFields(f("Mention", actor.mention));
			}
		}

		if (banned.nick) embed.addFields(f("Nick", banned.nick, true));
		embed.addFields(f("Expiration", `<t:${unixTime}:R>`, true));
		embed.addFields(f("Ban Reason", banReason.slice(0, 1900)));
		embed.addFields(f("Unban Reason", unbanReason.slice(0, 1900)));
		embed.addFields(
			f(
				"SteamID",
				`[${bannedSteamId64}](https://steamcommunity.com/profiles/${bannedSteamId64}) (${banned.steamId})`
			)
		);
		embed.setThumbnail(bannedAvatar ?? null);
		embed.setColor("Green");

		try {
			if (notificationsChannel) await notificationsChannel.send({ embeds: [embed] });
		} catch (error) {
			logger(import.meta).error(error, "failed sending unban notification to thread");
		}
		const relayChannel = (guild.channels.cache.get(discord.config.channels.relay) ??
			(await discord.channels.fetch(discord.config.channels.relay).catch(() => undefined))) as
			Discord.TextChannel | undefined;
		try {
			if (relayChannel) await relayChannel.send({ embeds: [embed] });
		} catch (error) {
			logger(import.meta).error(error, "failed sending unban notification to relay");
		}
	}
}

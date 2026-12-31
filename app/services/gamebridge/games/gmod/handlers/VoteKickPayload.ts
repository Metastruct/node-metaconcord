import * as Discord from "discord.js";
import SteamID from "steamid";

import type GmodConnection from "#/app/services/gamebridge/games/gmod/GmodConnection.ts";
import type { RemoteDB } from "#/app/services/sql/RemoteDB.ts";
import { logger } from "#lib/logger";
import { f } from "#utils";
import { openNotificationThread } from "./notificationThread.ts";
import Payload from "./Payload.ts";
import type { VoteKickRequest } from "./structures/index.ts";
import requestSchema from "./structures/VoteKickRequest.json" with { type: "json" };

const log = logger(import.meta);

function reasonToReaction(reason?: string) {
	if (typeof reason !== "string")
		return "❌";

	if (reason.includes("Player left"))
		return "🏃‍♂️";
	if (reason.includes("not enough coins"))
		return "💲";
	if (reason.includes("caller has left"))
		return "🤦‍♂️";
	if (reason.includes("Vote was aborted"))
		return "⛔";

	return "❌";
}

export default class VoteKickPayload extends Payload {
	protected static override requestSchema = requestSchema;
	private static votekickCache: {
		[steamId64: string]: number;
	} = {};

	private static async getVotekickCount(steamId64: string, remoteDB: RemoteDB): Promise<number> {
		const cachedCount = this.votekickCache[steamId64];
		if (typeof cachedCount === "number")
			return cachedCount;

		const rows = await remoteDB.query(
			"SELECT votekick_amount FROM playerstats WHERE accountid = $1",
			[new SteamID(steamId64).accountid]
		);

		return this.votekickCache[steamId64] = rows[0]?.votekick_amount || 0;
	}

	private static async incrementVotekickCount(steamId64: string, remoteDB: RemoteDB): Promise<number> {
		const initialCount = await this.getVotekickCount(steamId64, remoteDB);
		return this.votekickCache[steamId64] = initialCount + 1;
	}

	static override async handle(payload: VoteKickRequest, server: GmodConnection): Promise<void> {
		super.handle(payload, server);

		const { offender, reporter, reason, result } = payload.data;
		const { bridge, discord } = server;
		const steam = bridge.tryOrFailService("Steam");

		if (!discord.ready) return;

		const guild = discord.guilds.cache.get(discord.config.bot.primaryGuildId);
		if (!guild) return;

		const notificationsChannel = await openNotificationThread(
			discord,
			discord.config.threads.votekicks
		);

		const relayChannel = guild.channels.cache.get(discord.config.channels.relay) ??
			(await discord.channels.fetch(discord.config.channels.relay).catch(() => undefined));

		if (result) {
			const success = result.success;
			const reason = result.reason;

			if (success) {
				if (relayChannel) {
					await this.getLastReport(payload.data, relayChannel as Discord.TextChannel)
						.then(msg => msg?.react("✅"))
						.catch(error => log.error(error));
				}
				if (notificationsChannel) {
					await this.getLastReport(payload.data, notificationsChannel)
						.then(msg => msg?.react("✅"))
						.catch(error => log.error(error));
				}
				return;
			}

			if (relayChannel) {
				await this.getLastReport(
					payload.data,
					relayChannel as Discord.TextChannel
				).then(msg =>
					msg?.react(reasonToReaction(reason))
				);
			}
			if (notificationsChannel) {
				await this.getLastReport(payload.data, notificationsChannel).then(msg =>
					msg?.react(reasonToReaction(reason))
				);
			}
			return;
		}

		let message = reason;
		if (message.trim().length === 0) message = "No reason provided..?";

		const reporterSteamId64 = new SteamID(reporter.steamID).getSteamID64();
		const offenderSteamId64 = offender.steamID.startsWith("STEAM")
			? new SteamID(offender.steamID).getSteamID64()
			: offender.steamID;
		const reporterAvatar = await steam.getUserAvatar(reporterSteamId64);
		const offenderAvatar = await steam.getUserAvatar(offenderSteamId64);

		const embed = new Discord.EmbedBuilder()
			.setAuthor({
				name: `${reporter.nick} started a votekick`,
				iconURL: reporterAvatar,
				url: `https://steamcommunity.com/profiles/${reporterSteamId64}`,
			})
			.addFields(f("Nick", offender.nick))
			.addFields(f("Message", message))
			.addFields(
				f(
					"SteamID",
					`[${offenderSteamId64}](https://steamcommunity.com/profiles/${offenderSteamId64}) (${offender.steamID})`
				)
			)
			.setThumbnail(offenderAvatar ?? null)
			.setColor(0xC4_AF_21);

		if (offenderSteamId64 !== "BOT") {
			const remoteDB = bridge.tryOrFailService("RemoteDB");
			const votekickCount = await this.incrementVotekickCount(offenderSteamId64, remoteDB);
			if (votekickCount > 0) {
				embed.addFields(f("Total Votekick Amount", String(votekickCount)));
			}
		}

		try {
			if (notificationsChannel) await notificationsChannel.send({ embeds: [embed] });
		} catch (error) {
			log.error(error, "failed sending votekick notification to thread");
		}
		try {
			if (relayChannel) await (relayChannel as Discord.TextChannel).send({ embeds: [embed] });
		} catch (error) {
			log.error(error, "failed sending votekick notification to relay");
		}
	}

	static async getLastReport(
		data: {
			offender: { nick: string; steamID: string };
			reporter: { nick: string; steamID: string };
			reason: string;
			success?: boolean;
		},
		channel: Discord.ThreadChannel | Discord.TextChannel
	): Promise<Discord.Message | undefined> {
		return (channel as unknown as Discord.TextChannel).messages.cache
			.filter(
				msg =>
					msg.author.id === msg.client.user?.id &&
					msg.embeds.some(
						e =>
							e.author?.name?.includes("votekick") &&
							e.fields.some(f => f.value.includes(data.offender.steamID))
					)
			)
			.sorted()
			.last();
	}
}

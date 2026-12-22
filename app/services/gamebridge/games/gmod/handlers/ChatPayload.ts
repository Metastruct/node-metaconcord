import type GmodConnection from "#/app/services/gamebridge/games/gmod/GmodConnection.ts";
import {
	prepareGameChat,
	readDiscordMessage,
	redeemFromGameChat,
	sendGameChat,
} from "../chatRelay.ts";
import Payload from "./Payload.ts";
import requestSchema from "./structures/ChatRequest.json" with { type: "json" };
import responseSchema from "./structures/ChatResponse.json" with { type: "json" };
import type { ChatRequest, ChatResponse } from "./structures/index.ts";

/** The relay for game servers that are not on crosschat, see services/crosschat for the others. */
const onCrosschat = (server: GmodConnection): boolean =>
	server.bridge.tryService("Crosschat")?.isOnline(server.config.id) ?? false;

export default class ChatPayload extends Payload {
	protected static override requestSchema = requestSchema;
	protected static override responseSchema = responseSchema;

	static override async initialize(server: GmodConnection): Promise<void> {
		const discord = server.discord;
		discord.on("messageCreate", async msg => {
			if (msg.channel.id !== server.discord.config.channels.relay) return;
			if (msg.author.bot || !msg.author.client || onCrosschat(server)) return;

			if (msg.partial) {
				msg = await msg.fetch();
			}

			const payload = await readDiscordMessage(msg);
			if (payload) await this.send(payload, server);
		});
	}

	static override async handle(payload: ChatRequest, server: GmodConnection): Promise<void> {
		super.handle(payload, server);
		if (onCrosschat(server)) return;

		const { player, content } = payload.data;
		const { bridge, discord } = server;

		if (await redeemFromGameChat(bridge, server.config.id, player, content)) return;
		if (!discord.ready) return;

		const guild = discord.guilds.cache.get(discord.config.bot.primaryGuildId);
		if (!guild) return;

		await sendGameChat(
			bridge,
			await prepareGameChat(bridge, guild, {
				label: `#${server.config.id}`,
				nick: player.nick,
				steamId64: player.steamId64,
				content,
			})
		);
	}

	static override async send(payload: ChatResponse, server: GmodConnection): Promise<void> {
		super.send(payload, server);
	}
}

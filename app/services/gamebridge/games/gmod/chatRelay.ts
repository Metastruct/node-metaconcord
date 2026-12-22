import * as Discord from "discord.js";

import { logger } from "#lib/logger";
import { within } from "#lib/orderedQueue";
import { formatDiscordMessage } from "../../discord/formatDiscordMessage.ts";
import type GameBridge from "../../GameBridge.ts";
import { matchLinkCode, redeemLinkFromChat } from "../../linkChat.ts";
import type { ChatResponse } from "./handlers/structures/index.ts";
import { chatWebhook } from "./webhooks.ts";

/**
 * What the two ways between the Discord relay channel and the game servers share: crosschat
 * (services/crosschat) for servers that are on it, and ChatPayload for those that are not.
 */

const log = logger(import.meta);

/** A lookup that takes longer must not hold up the chat. */
const LOOKUP_TIME = 5 * 1000;
const MAX_MENTIONS = 5;

/** The message as the game shows it, or undefined if it isn't for the game. */
export const readDiscordMessage = async (
	msg: Discord.Message
): Promise<ChatResponse | undefined> => {
	if (msg.author.bot) return;

	const mainMsg = await formatDiscordMessage(msg);
	let reply: Discord.Message | undefined;
	if (msg.reference) {
		try {
			switch (msg.reference.type) {
				case Discord.MessageReferenceType.Default: {
					reply = await msg.fetchReference();
					break;
				}
				case Discord.MessageReferenceType.Forward: {
					// who knows maybe discord will add more
					const newContent = mainMsg.content;
					const snapshot = msg.messageSnapshots.first(); // discord currently only supports one snapshot
					if (!snapshot) return;
					const referenceMessage = await formatDiscordMessage(snapshot);

					mainMsg.content = `-> Forwarded\n${referenceMessage.content}\n${newContent}`;
					break;
				}
			}
		} catch { /* empty */ }
	}

	return {
		user: {
			id: msg.author.id,
			username: mainMsg.username ?? "wtf", // I wish I knew how to typeguard this
			nick: mainMsg.nickname,
			color: mainMsg.color,
			avatar_url: mainMsg.avatar ?? "https://cdn.discordapp.com/embed/avatars/0.png",
		},
		msgID: msg.id,
		content: mainMsg.content,
		replied_message: reply && {
			msgID: reply.id,
			content: reply.content,
			ingameName: reply.webhookId ? reply.author.username : "",
		},
	};
};

export type GameChat = {
	/** what goes in front of the name, like "#3" */
	label: string;
	nick: string;
	steamId64: string;
	content: string;
	/** ping only people mentioned as @name, not raw ids and roles */
	onlyNamed?: boolean;
};

/** Everything slow about a message, so that several can be prepared at once and still be sent in order. */
export const prepareGameChat = async (
	bridge: GameBridge,
	guild: Discord.Guild,
	{ label, nick, steamId64, content, onlyNamed }: GameChat
): Promise<Discord.WebhookMessageCreateOptions> => {
	const avatar = steamId64
		? await within(
			bridge.tryOrFailService("Steam").getUserAvatar(steamId64),
			LOOKUP_TIME,
			undefined
		)
		: undefined;

	const named: string[] = [];
	const mentions = new Map(content.matchAll(/@(\S+)/g).map(m => [m[0], m[1]]));
	for (const [mention, name] of mentions.entries().take(MAX_MENTIONS)) {
		const users = await guild.members
			.fetch({ query: name, limit: 1, time: LOOKUP_TIME })
			.catch(error => {
				log.warn(error, "could not look up a mention");
			});
		const user = users?.first();
		if (!user) continue;
		named.push(user.id);
		content = content.replaceAll(mention, `<@${user.id}>`);
	}

	return {
		content: content.slice(0, 2000),
		username: `${label} ${nick
			.slice(0, 77)
			.replaceAll("discord", "discоrd")
			.replaceAll("Discord", "Discоrd")}`.slice(0, 80),
		avatarURL: avatar,
		allowedMentions: onlyNamed ? { parse: [], users: named } : { parse: ["users", "roles"] },
	};
};

export const sendGameChat = async (
	bridge: GameBridge,
	message: Discord.WebhookMessageCreateOptions
): Promise<void> => {
	const content = message.content ?? "";
	bridge.tryOrFailService("Motd").pushMessage(content);
	await bridge.tryOrFailService("Markov").learn(content);
	await chatWebhook().send(message).catch(log.error.bind(log));
};

/** Handles METACONCORD_LINK codes. True if it was one, those must not be shown to anybody. */
export const redeemFromGameChat = async (
	bridge: GameBridge,
	serverId: number,
	player: { nick: string; steamId64: string },
	content: string
): Promise<boolean> => {
	const linkCode = matchLinkCode(content);
	if (!linkCode) return false;

	const avatar = await bridge.tryOrFailService("Steam").getUserAvatar(player.steamId64);
	const result = await redeemLinkFromChat(
		bridge,
		linkCode,
		"steam",
		player.steamId64,
		player.nick,
		avatar
	);
	await bridge.servers.gmod
		.get(serverId)
		?.sendLua(
			`local p = player.GetBySteamID64(${JSON.stringify(player.steamId64)}) ` +
				`if IsValid(p) then p:ChatPrint(${JSON.stringify(result.message)}) end`
		)
		.catch(error => log.warn(error, "could not answer a link code in game"));
	return true;
};

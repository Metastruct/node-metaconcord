import type * as Discord from "discord.js";

import type { Container } from "#/app/Container.ts";
import { Service } from "#/app/Service.ts";
import { Accounts } from "#/app/services/Accounts.ts";
import type { DiscordBot } from "#/app/services/discord/index.ts";
import {
	prepareGameChat,
	readDiscordMessage,
	redeemFromGameChat,
	sendGameChat,
} from "#/app/services/gamebridge/games/gmod/chatRelay.ts";
import type { ChatResponse } from "#/app/services/gamebridge/games/gmod/handlers/structures/index.ts";
import type { GameBridge } from "#/app/services/gamebridge/index.ts";
import { matchLinkCode } from "#/app/services/gamebridge/linkChat.ts";
import { logger } from "#lib/logger";
import { OrderedQueue, within } from "#lib/orderedQueue";
import { CrosschatLink, type RemoteUser } from "./CrosschatLink.ts";

import config from "#config/crosschat.json" with { type: "json" };

const log = logger(import.meta);

const WEBCHAT = 0;
/** chat_teams.lua in crosschat_mqtt gives it its name and color */
const DISCORD_TEAM = 4002;
/** Discord users are "on the server" from their first message until they were quiet for this long. */
const IDLE_TIME = 15 * 60 * 1000;
/** A Steam link lookup that takes longer must not hold up the chat. */
const LOOKUP_TIME = 5 * 1000;

const logError = (error: unknown) => log.error(error, "relay failed");

type Session = { id: number; steamId64: string; idle: NodeJS.Timeout };

/**
 * The Discord relay channel as a server on crosschat, next to the game servers and the webchat.
 * Without a broker in config/crosschat.json, or for a server that isn't on crosschat, the relay in
 * gamebridge/games/gmod/handlers/ChatPayload.ts does the work.
 */
export class Crosschat extends Service.withDependencies({
	hard: ["GameBridge", "DiscordBot"],
	soft: ["Accounts", "Steam", "Motd", "Markov"],
}) {
	override readonly name = "Crosschat";

	private bridge!: GameBridge;
	private bot!: DiscordBot;
	private link: CrosschatLink | undefined;
	private readonly sessions = new Map<string, Session>();
	private readonly toGame = new OrderedQueue(logError);
	private readonly toDiscord = new OrderedQueue(logError);
	// from the clock, so that an id isn't given to somebody else after a restart
	private nextId = Math.floor((Date.now() - Date.UTC(2025, 0, 1)) / 1000);

	constructor(container: Container) {
		super(container);
	}

	override async init(): Promise<void> {
		this.bridge = this.getService("GameBridge");
		this.bot = this.getService("DiscordBot");
	}

	override async start(): Promise<void> {
		if (!config.mqtt.server) {
			log.info("crosschat is not configured");
			return;
		}
		const link = new CrosschatLink(config);
		this.link = link;
		link.on("say", (server, user, text) => this.fromGame(server, user, text));
		this.bot.discord.on("messageCreate", msg => this.fromDiscord(msg));
		// not before we can pass anything on
		if (this.bot.ready) link.connect();
		else this.bot.discord.once("clientReady", () => link.connect());
	}

	/** Whether chat to and from this server goes through crosschat right now. */
	isOnline(server: number): boolean {
		return this.bot.ready && (this.link?.isOnline(server) ?? false);
	}

	private fromDiscord(msg: Discord.Message): void {
		if (msg.channelId !== this.bot.config.channels.relay || msg.author?.bot) return;
		// decided now, like in ChatPayload, or a server that comes or goes meanwhile gets it twice or never
		const servers = this.link?.onlineServers();
		this.toGame.add(
			Promise.all([
				this.bot.fetchPartial(msg).then(readDiscordMessage),
				within(this.steamId(msg.author.id), LOOKUP_TIME, undefined),
			]),
			([message, steamId64]) => {
				if (message) this.say(message, steamId64, servers);
			}
		);
	}

	/** Join and message go out on the same connection, so nobody sees them the wrong way around. */
	private say(
		{ user, content, msgID, replied_message }: ChatResponse,
		steamId64: string | undefined,
		servers: ReadonlySet<number> | undefined
	): void {
		const session = this.session(user.id, steamId64);
		this.link?.setUser({
			id: session.id,
			name: user.nick || user.username,
			steamId64: session.steamId64,
			team: DISCORD_TEAM,
			extra: {
				discord_id: user.id,
				username: user.username,
				color: user.color,
				avatar: user.avatar_url,
			},
		});
		this.link?.say(session.id, content, {
			msg_id: msgID,
			...(replied_message && {
				reply_id: replied_message.msgID,
				reply_name: replied_message.ingameName,
				reply_text: replied_message.content.slice(0, 500),
			}),
		}, servers);
	}

	/** steamId64 is undefined if it could not be looked up. */
	private session(discordId: string, steamId64: string | undefined): Session {
		let session = this.sessions.get(discordId);
		if (session && (steamId64 === undefined || steamId64 === session.steamId64)) {
			session.idle.refresh();
			return session;
		}
		// linked or unlinked since, for the others that is somebody else
		if (session) {
			clearTimeout(session.idle);
			this.link?.removeUser(session.id);
		}
		const id = this.nextId++;
		const idle = setTimeout(() => {
			this.sessions.delete(discordId);
			this.link?.removeUser(id);
		}, IDLE_TIME);
		idle.unref();
		session = { id, steamId64: steamId64 ?? "", idle };
		this.sessions.set(discordId, session);
		return session;
	}

	/** Only a link that proves ownership, or people could appear as somebody else in game. */
	private async steamId(discordId: string): Promise<string | undefined> {
		try {
			const account = await this.tryService("Accounts")?.byLink("discord", discordId);
			return (account && Accounts.verifiedLink(account, "steam")?.providerId) ?? "";
		} catch (error) {
			log.warn(error, "could not look up a Steam link");
			return undefined;
		}
	}

	private fromGame(server: number, user: RemoteUser, content: string): void {
		const player = { nick: user.name, steamId64: user.steamId64 };
		if (matchLinkCode(content)) {
			// the webchat is not a place to prove who you are in game
			if (server === WEBCHAT) return;
			redeemFromGameChat(this.bridge, server, player, content).catch(error =>
				log.error(error, "link code failed")
			);
			return;
		}

		const guild = this.bot.getGuild();
		if (!guild) return;
		const web = server === WEBCHAT;
		const chat = { label: web ? "Web" : `#${server}`, ...player, content, onlyNamed: web };
		this.toDiscord.add(
			prepareGameChat(this.bridge, guild, chat),
			message => sendGameChat(this.bridge, message)
		);
	}
}

export default function CrosschatProvider(container: Container) {
	return new Crosschat(container);
}

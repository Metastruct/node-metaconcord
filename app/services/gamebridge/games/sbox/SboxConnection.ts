import type { request as WebSocketRequest } from "websocket";

import type GameBridge from "../../GameBridge.ts";
import type { ConnectionStatus, GameConnectionConfig, Player } from "../../GameConnection.ts";
import GameSocketConnection from "../../GameSocketConnection.ts";
import { attachHandlers } from "./handlers/index.ts";

export type SboxPlayer = Player & {
	ip: string;
	isBanned?: boolean;
};

export type SboxConnectionConfig = GameConnectionConfig & {
	ip?: string | string[];
};

export default class SboxConnection extends GameSocketConnection {
	declare config: SboxConnectionConfig;
	declare status: ConnectionStatus<SboxPlayer>;
	defcon!: number;
	gamemode!: {
		folderName: string;
		name: string;
	};
	gamemodes!: string[];
	hostname?: string;
	maxPlayers?: number;
	serverUptime!: number;
	joinLink?: string;
	/** epoch ms the server booted, derived from serverUptime when it was received */
	serverUpSince?: number;
	mapUptime!: number;

	constructor(config: {
		req?: WebSocketRequest;
		bridge: GameBridge;
		serverConfig: SboxConnectionConfig;
	}) {
		super(config);
		this.config = config.serverConfig;
	}

	protected attachHandlers(): void {
		attachHandlers(this);
	}

	protected initialPresence(): void {
		this.discord.user?.setAvatar("https://gitlab.com/metastruct/branding/-/raw/master/icons/seagull_sbox.png?inline=false");
		this.setPresence("idle", { afk: true, state: "waiting for data" });
	}

	protected async postDisconnected(): Promise<void> {
		const { default: StatusPayload } = await import("./handlers/StatusPayload.ts");
		await StatusPayload.handle({ name: "StatusPayload", data: {} }, this);
	}

	protected get ownServerList() {
		return this.bridge.servers.sbox;
	}
}

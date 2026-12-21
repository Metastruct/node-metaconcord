import type { WsRouter } from "#/app/services/webapp/WsRouter.ts";
import { attachWsGame } from "../../attachWsGame.ts";
import type GameBridge from "../../GameBridge.ts";
import SboxConnection, { type SboxConnectionConfig } from "./SboxConnection.ts";

import servers from "#config/sbox.servers.json" with { type: "json" };

export function attachSbox(bridge: GameBridge, router: WsRouter): void {
	attachWsGame<SboxConnectionConfig, SboxConnection>({
		bridge,
		router,
		path: "/sbox/ws",
		servers,
		ownServerList: bridge.servers.sbox,
		create: ({ req, bridge, serverConfig }) =>
			new SboxConnection({ req, bridge, serverConfig }),
	});
}

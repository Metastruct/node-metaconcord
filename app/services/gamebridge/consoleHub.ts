import { logger } from "#lib/logger";
import type GameBridge from "./GameBridge.ts";
import type { WsGameConnection } from "./Payload.ts";

const log = logger(import.meta);

/** Games whose console rides their own game websocket rather than the host. */
export type ConsoleGame = "gmod" | "minecraft" | "sbox";

export type ConsoleSegment = { text: string; color?: string };
export type ConsoleLine = {
	level: string;
	text: string;
	color?: string;
	/** per-colour pieces, when one line was printed in several colours */
	parts?: ConsoleSegment[];
	/** a bridge event rather than game output, the site shows it past the level filter */
	marker?: ConsoleMarker;
	/** epoch ms, set on markers so the site can print the viewer's local time */
	time?: number;
};
export type ConsoleMarker = "connected" | "disconnected";
export type ConsoleEvent =
	{ type: "lines"; lines: ConsoleLine[]; replay: boolean } | { type: "meta"; text: string };
export type ConsoleListener = (event: ConsoleEvent) => void;

/** Lines kept per server, under the site's own 3000-line terminal buffer. */
const BACKLOG = 2000;

type ServerConsole = {
	/** FIFO of the most recent lines: oldest drop off as new ones arrive */
	backlog: ConsoleLine[];
	listeners: Set<ConsoleListener>;
};

/**
 * One console per game server, keyed "<game>:<id>" since ids are only unique
 * per game. A server streams from the moment it connects and never stops, so
 * the backlog is there whether or not anyone is watching and reopening the
 * site paints scrollback instead of an empty terminal. Lives outside the
 * connection objects, which are recreated on every reconnect.
 */
const consoles = new Map<string, ServerConsole>();

const key = (game: ConsoleGame, id: number) => `${game}:${id}`;

const consoleFor = (game: ConsoleGame, id: number): ServerConsole => {
	let state = consoles.get(key(game, id));
	if (!state) {
		state = { backlog: [], listeners: new Set() };
		consoles.set(key(game, id), state);
	}
	return state;
};

const live = (bridge: GameBridge, game: ConsoleGame, id: number): WsGameConnection | undefined => {
	const server = bridge.servers[game].get(id);
	return server?.wsConnection?.connected ? server : undefined;
};

/** Every game names its handler ConsolePayload; only the module path differs. */
async function sendAction(
	game: ConsoleGame,
	server: WsGameConnection,
	action: "subscribe" | "unsubscribe" | "command",
	command?: string,
	runner?: string
): Promise<void> {
	const { default: ConsolePayload } =
		game === "gmod"
			? await import("./games/gmod/handlers/ConsolePayload.ts")
			: (game === "minecraft"
				? await import("./games/minecraft/handlers/ConsolePayload.ts")
				: await import("./games/sbox/handlers/ConsolePayload.ts"));
	await ConsolePayload.send(
		command === undefined ? { action } : { action, command, runner },
		server
	);
}

export const consoleHub = {
	/**
	 * Starts the stream for a freshly connected server. Called on every
	 * connection, so it doubles as the re-arm after a reconnect.
	 */
	start(game: ConsoleGame, server: WsGameConnection): void {
		// an empty backlog means metaconcord has never seen this server stream,
		// so there is nothing to mark a reconnect against
		if (consoleFor(game, server.config.id).backlog.length > 0) {
			consoleHub.mark(game, server.config.id, "connected");
		}
		sendAction(game, server, "subscribe").catch(error => log.warn(error));
	},

	/** Adds a viewer and hands back the backlog for it to paint first. */
	attach(game: ConsoleGame, id: number, listener: ConsoleListener): ConsoleLine[] {
		const state = consoleFor(game, id);
		state.listeners.add(listener);
		return state.backlog.slice();
	},

	/** Drops a viewer. The stream is independent of who is watching. */
	detach(game: ConsoleGame, id: number, listener: ConsoleListener): void {
		consoles.get(key(game, id))?.listeners.delete(listener);
	},

	/** Runs a command as the server console; output comes back through the log stream. */
	async command(
		bridge: GameBridge,
		game: ConsoleGame,
		id: number,
		command: string,
		runner: string
	): Promise<boolean> {
		const server = live(bridge, game, id);
		if (!server) return false;
		await sendAction(game, server, "command", command, runner);
		return true;
	},

	/**
	 * Drops a connection marker into the stream. It lands in the backlog, so a
	 * viewer opening the console after a crash or restart still sees the gap.
	 */
	mark(game: ConsoleGame, id: number, marker: ConsoleMarker): void {
		const text = marker === "connected" ? "server connected" : "server connection lost";
		consoleHub.emit(game, id, {
			type: "lines",
			lines: [{ level: "INFO", text, marker, time: Date.now() }],
			replay: false,
		});
	},

	emit(game: ConsoleGame, id: number, event: ConsoleEvent): void {
		const state = consoleFor(game, id);
		if (event.type === "lines") {
			// the game keeps a replay ring of its own, which is only useful to
			// seed an empty backlog; past that it repeats what we already hold
			if (event.replay && state.backlog.length > 0) return;
			state.backlog.push(...event.lines);
			if (state.backlog.length > BACKLOG) {
				state.backlog.splice(0, state.backlog.length - BACKLOG);
			}
		}
		for (const listener of state.listeners) {
			try {
				listener(event);
			} catch (error) {
				log.warn(error, "console listener failed");
			}
		}
	},
};

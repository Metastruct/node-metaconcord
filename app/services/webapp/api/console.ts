import type { connection as WebSocketConnection } from "websocket";

import { type ConsoleGame, consoleHub, type ConsoleListener } from "#/app/services/gamebridge/consoleHub.ts";
import type GameBridge from "#/app/services/gamebridge/GameBridge.ts";
import type { GmodConnectionConfig } from "#/app/services/gamebridge/games/gmod/GmodConnection.ts";
import type { MinecraftConnectionConfig } from "#/app/services/gamebridge/games/minecraft/MinecraftConnection.ts";
import type { SboxConnectionConfig } from "#/app/services/gamebridge/games/sbox/SboxConnection.ts";
import type { WebApp } from "#/app/services/webapp/index.ts";
import { logger } from "#lib/logger";
import { getSession, getSessionFromCookieHeader, isStaff, type Session } from "./auth/session.ts";

import gmodServers from "#config/gmod.servers.json" with { type: "json" };
import minecraftServers from "#config/minecraft.servers.json" with { type: "json" };
import sboxServers from "#config/sbox.servers.json" with { type: "json" };

const log = logger(import.meta);

/**
 * "Rocket": the game server console for the website.
 *
 * Both games stream their console over their own game websocket: gmod through
 * the addon's gm_enginespew hook, Minecraft through the mod's log appender.
 * Commands run as the server console, attributed to the viewer (see consoleHub).
 *
 * Servers are addressed by "<game>:<id>" since ids are only unique per game.
 */

const MAX_LINES_PER_SECOND = 20;

// gserv verbs the console exposes as buttons, kept to the safe live-update set
const GSERV_ACTIONS = ["rehash", "merge_repos", "rehashskeleton", "update_repos"] as const;

type HostedServer = {
	key: string;
	game: ConsoleGame;
	id: number;
	name: string;
	label?: string;
	gserv: boolean;
};

/** Auth, rate limit and framing shared by both console transports. */
abstract class ConsoleSession {
	protected closed = false;
	private lineTimes: number[] = [];
	private readonly expiryTimer: ReturnType<typeof setTimeout>;

	protected readonly conn: WebSocketConnection;
	protected readonly user: Session;
	protected readonly server: HostedServer;

	constructor(
		conn: WebSocketConnection,
		user: Session,
		server: HostedServer
	) {
		this.conn = conn;
		this.user = user;
		this.server = server;

		// the session was only checked at upgrade time, close the socket once it expires
		this.expiryTimer = setTimeout(
			() => {
				this.send({ type: "exit", reason: "session expired, log in again" });
				this.close(4001, "session expired");
			},
			// setTimeout tops out at 2^31-1 ms and fires at once past it, sessions last longer
			Math.min(Math.max(0, user.expiresAt - Date.now()), 2 ** 31 - 1)
		);
		conn.on("close", () => this.close());
		conn.on("message", msg => {
			if (msg.type !== "utf8") return;
			try {
				this.handle(JSON.parse(msg.utf8Data));
			} catch {
				// ignore malformed frames
			}
		});
	}

	/** Attaches the transport. Separate from the constructor so subclass fields exist by then. */
	start(): this {
		this.open().catch(error => {
			// the viewer switched away mid-attach: teardown kills the pending
			// connect, which then rejects; a cancellation, not a failure
			if (this.closed) return;
			log.error({ err: error, server: this.server.name }, "console open failed");
			this.send({ type: "exit", reason: "could not attach to the console" });
			this.close();
		});
		return this;
	}

	protected send(data: unknown): void {
		if (this.conn.connected) this.conn.sendUTF(JSON.stringify(data));
	}

	protected abstract open(): Promise<void>;
	protected abstract input(line: string): void;
	protected abstract dispose(): void;
	protected runGserv(_command: unknown): void {}

	private handle(msg: { type?: string; line?: unknown; command?: unknown }): void {
		if (this.user.expiresAt < Date.now()) {
			this.close(4001, "session expired");
			return;
		}
		if (msg.type === "gserv") {
			this.runGserv(msg.command);
			return;
		}
		if (msg.type !== "input" || typeof msg.line !== "string") return;
		const now = Date.now();
		this.lineTimes = this.lineTimes.filter(t => now - t < 1000);
		if (this.lineTimes.length >= MAX_LINES_PER_SECOND) {
			this.send({ type: "meta", text: "too many commands, slow down" });
			return;
		}
		this.lineTimes.push(now);
		const line = msg.line.replaceAll(/[\r\n]/g, " ").slice(0, 2000);
		log.warn({ login: this.user.login, server: this.server.name }, line);
		this.input(line);
	}

	protected close(code?: number, description?: string): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.expiryTimer);
		this.dispose();
		if (this.conn.connected) this.conn.close(code, description);
	}
}

/**
 * One console session for either game: the game's own websocket carries the log
 * stream and the commands, so the only per-game difference left is which server
 * list the id belongs to.
 */
class BridgeConsoleSession extends ConsoleSession {
	private listener?: ConsoleListener;
	private gservRunning = false;
	private readonly bridge: GameBridge;

	constructor(
		conn: WebSocketConnection,
		user: Session,
		server: HostedServer,
		bridge: GameBridge
	) {
		super(conn, user, server);
		this.bridge = bridge;
	}

	protected async open(): Promise<void> {
		this.listener = event => {
			if (event.type === "meta") {
				this.send({ type: "meta", text: event.text });
				return;
			}
			// levels ride along so the site can color and filter per line
			if (event.lines.length > 0) {
				this.send({ type: "log", lines: event.lines, replay: event.replay });
			}
		};
		const backlog = consoleHub.attach(this.server.game, this.server.id, this.listener);
		this.send({ type: "ready" });
		// the hub streams from the moment a server connects, so a viewer joins
		// mid-stream and gets the scrollback the site would otherwise not have
		if (backlog.length > 0) this.send({ type: "log", lines: backlog, replay: true });
		if (!this.bridge.servers[this.server.game].get(this.server.id)?.wsConnection?.connected) {
			this.send({ type: "meta", text: "server not connected, waiting" });
		}
		log.info(`console opened on '${this.server.name}' by ${this.user.login}`);
	}

	protected input(line: string): void {
		// the runner rides with the command; both games print their own
		// "[RCON] <user> ran ..." line, so it shows up in this same stream
		consoleHub
			.command(this.bridge, this.server.game, this.server.id, line, this.user.login)
			.then(sent => {
				if (!sent) this.send({ type: "meta", text: "server not connected" });
			})
			.catch(error => log.warn(error, "console command failed"));
	}

	/** Runs a gserv verb on the host, streaming its output into the terminal. */
	protected override runGserv(command: unknown): void {
		if (typeof command !== "string" || !GSERV_ACTIONS.includes(command as never)) return;
		if (this.gservRunning || this.server.game !== "gmod") return;
		const server = this.bridge.servers.gmod.get(this.server.id);
		if (!server) return;

		this.gservRunning = true;
		log.warn(
			{ login: this.user.login, server: this.server.name, gserv: command },
			"gserv action"
		);
		this.send({ type: "meta", text: `> gserv ${command}` });

		server
			.runGserv(command, chunk =>
				this.send({ type: "log", lines: [{ level: "INFO", text: chunk.trimEnd() }] })
			)
			.then(result => {
				if (result.error) this.send({ type: "meta", text: `gserv: ${result.error}` });
				this.send({ type: "meta", text: `> gserv ${command} done` });
				this.send({ type: "gserv-done", command, ok: result.ok });
			})
			.finally(() => (this.gservRunning = false));
	}

	protected dispose(): void {
		if (this.listener) {
			consoleHub.detach(this.server.game, this.server.id, this.listener);
		}
	}
}

const hostedServers = (): HostedServer[] => [
	...(gmodServers as GmodConnectionConfig[]).map(s => ({
		key: `gmod:${s.id}`,
		game: "gmod" as const,
		id: s.id,
		name: s.name,
		label: s.label,
		gserv: true,
	})),
	...(minecraftServers as MinecraftConnectionConfig[]).map(s => ({
		key: `minecraft:${s.id}`,
		game: "minecraft" as const,
		id: s.id,
		name: s.name,
		label: s.label,
		gserv: false,
	})),
	...(sboxServers as SboxConnectionConfig[]).map(s => ({
		key: `sbox:${s.id}`,
		game: "sbox" as const,
		id: s.id,
		name: s.name,
		label: s.label,
		gserv: false,
	})),
];

export default function consoleAPI(webApp: WebApp): void {
	const bridge = () => webApp.tryOrFailService("GameBridge");

	const liveConnection = (server: HostedServer) =>
		bridge().servers[server.game].get(server.id);

	const isConnected = (server: HostedServer) => !!liveConnection(server)?.wsConnection?.connected;

	webApp.app.get("/console/servers", async (req, res) => {
		res.set("Cache-Control", "no-store");
		if (!isStaff(await getSession(req))) {
			res.status(401).json({ error: "not allowed" });
			return;
		}
		res.json(
			hostedServers().map(s => ({
				...s,
				connected: isConnected(s),
				map: liveConnection(s)?.mapName,
				players: liveConnection(s)?.status?.players?.length ?? 0,
			}))
		);
	});

	webApp.app.get("/console/status/:key", async (req, res) => {
		res.set("Cache-Control", "no-store");
		if (!isStaff(await getSession(req))) {
			res.status(401).json({ error: "not allowed" });
			return;
		}
		const server = hostedServers().find(s => s.key === req.params.key);
		if (!server) {
			res.status(404).json({ error: "unknown server" });
			return;
		}
		const connected = isConnected(server);
		const history = bridge().statsFor(server.game, server.id);
		const current = history.latest();
		const stats = { current, history: history.toArray() };

		if (server.game === "gmod") {
			const conn = bridge().servers.gmod.get(server.id);
			res.json({
				connected,
				game: server.game,
				map: conn?.mapName,
				players: current?.players ?? conn?.status?.players?.length ?? 0,
				max: conn?.maxPlayers,
				tick: connected ? { label: "fps", value: current?.tick } : undefined,
				stats,
			});
			return;
		}

		if (server.game === "sbox") {
			const conn = bridge().servers.sbox.get(server.id);
			res.json({
				connected,
				game: server.game,
				map: conn?.mapName,
				players: current?.players ?? conn?.status?.players?.length ?? 0,
				stats,
			});
			return;
		}

		const conn = bridge().servers.minecraft.get(server.id);
		res.json({
			connected,
			game: server.game,
			players: current?.players ?? conn?.status?.players?.length ?? 0,
			max: conn?.lastStatus?.maxPlayers,
			tick: connected ? { label: "tps", value: current?.tick } : undefined,
			mspt: connected ? conn?.lastMspt : undefined,
			stats,
		});
	});

	webApp.ws.route("/console/ws", async req => {
		const session = await getSessionFromCookieHeader(req.httpRequest.headers.cookie);
		if (!isStaff(session)) {
			req.reject(session ? 403 : 401);
			return;
		}
		const allowed = [...webApp.config.allowedOrigins, webApp.config.url];
		if (!allowed.includes(req.origin) && process.env.NODE_ENV !== "development") {
			log.warn(`console ws rejected, bad origin ${req.origin} for ${session.login}`);
			req.reject(403);
			return;
		}
		const key = new URL(req.httpRequest.url ?? "/", "http://x").searchParams.get("server");
		const server = hostedServers().find(s => s.key === key);
		if (!server) {
			req.reject(404);
			return;
		}
		const conn = req.accept(undefined, req.origin);
		new BridgeConsoleSession(conn, session, server, bridge()).start();
	});
}

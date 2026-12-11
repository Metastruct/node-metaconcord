import { createServer, type Server as HTTPServer } from "node:http";
import cookieParser from "cookie-parser";
import cors from "cors";
import type { Request, Response } from "express";
import express from "express";
import type pino from "pino";
import { pinoHttp } from "pino-http";

import { logger } from "#lib/logger";
import type { Container } from "#/app/Container.ts";
import { Service, ServiceNotEnabledError } from "#/app/Service.ts";
import APIs from "./api/index.ts";
import { WsRouter } from "./WsRouter.ts";

import config from "#config/webapp.json" with { type: "json" };

const log = logger("WebApp");

const PATH_IGNORE = [
	"/server-status",
	"/servers",
	"/discord/guild/emojis",
	"/discord/guild/widget",
	"/discord/guild/events",
	"/addons",
	"/auth/me",
	"/dashboard/logs",
	"/dashboard/static",
];

export class WebApp extends Service.withDependencies({
	hard: [],
	// only read through the untyped container from the API modules; the
	// endpoints 503 when one of them is missing
	soft: ["LocalDB", "Accounts", "Steam", "Github", "DiscordBot", "GameBridge", "DiscordMetadata"],
}) {
	override readonly name = "WebApp";
	config = config;
	app = express();
	http: HTTPServer;
	/** Single WebSocket server for the http server, routes are added by path. */
	ws: WsRouter;

	constructor(container: Container) {
		super(container);

		this.app.use(
			pinoHttp<Request, Response>({
				logger: log,
				base: undefined,
				customLogLevel: (_, res, err): pino.LevelWithSilent =>
					err || res.statusCode >= 500
						? "error"
						: (res.statusCode >= 400
							? "warn"
							: "debug"),
				autoLogging: { ignore: req => PATH_IGNORE.some(p => req.path.startsWith(p)) },
			})
		);

		if (
			!this.config.allowedOrigins?.length ||
			!this.config.siteUrl ||
			!this.config.cookieDomain
		) {
			throw new Error(
				"webapp.json needs allowedOrigins, siteUrl and cookieDomain (see webapp.example.json)"
			);
		}
		this.app.use(cors({ origin: this.config.allowedOrigins, credentials: true }));
		this.app.use(cookieParser(this.config.cookieSecret));

		this.app.set("trust proxy", 2);

		// create the server now (ws routes attach to it during init) but only
		// start listening once every service has initialized, see start()
		this.http = createServer(this.app);
		this.ws = new WsRouter(this.http);

		for (const addAPI of APIs) {
			addAPI(this);
		}

		this.app.use(
			(err: unknown, _req: Request, res: Response, next: (err?: unknown) => void): void => {
				if (err instanceof ServiceNotEnabledError) {
					res.status(503).json({ error: err.message });
					return;
				}
				next(err);
			}
		);
	}

	/** Only open the port once every service has finished init(). */
	override async start(): Promise<void> {
		this.http.listen(this.config.port, "0.0.0.0", () => {
			log.info(`HTTP server listening on ${this.config.port}`);
		});
	}
}

export default function WebAppProvider(container: Container) {
	return new WebApp(container);
};

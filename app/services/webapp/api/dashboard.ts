import type { NextFunction, Request, Response } from "express";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { type ChildProcess, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import util from "node:util";
import pug from "pug";
import type { connection as WebSocketConnection } from "websocket";

import { logBuffer, type LogLine } from "#/app/services/webapp/dashboard/LogBuffer.ts";
import type { WebApp } from "#/app/services/webapp/index.ts";
import { rateLimitKeyGenerator } from "#/app/services/webapp/rateLimit.ts";
import { logger } from "#lib/logger";
import { localeCompare } from "#utils";
import { getSession, getSessionFromCookieHeader, hasRole, type Session } from "./auth/session.ts";

const log = logger(import.meta);

/**
 * Admin dashboard served at `/`: live process output, a JS / bash REPL over a
 * websocket and an editor for the config files. Everything is behind the GitHub
 * team login from auth/github.ts.
 */

// only administrators get the dashboard, developers can still edit the website
const ADMIN_ROLE = "administrator";
const isDashboardAdmin = (session?: Session): session is Session => hasRole(session, ADMIN_ROLE);

const VIEW_DIR = path.join(process.cwd(), "resources", "dashboard");
// the directory the running code imports its JSON from (dist/config in prod, config/ in dev)
const CONFIG_DIR = new URL("../../../../config/", import.meta.url);
const CONFIG_NAME = /^[a-z0-9][a-z0-9.-]*\.json$/i;

const isConfigFile = (name: string): boolean =>
	CONFIG_NAME.test(name) && !name.endsWith(".example.json");

const listConfigs = async (): Promise<Array<{ name: string; content: unknown; error?: string }>> => {
	const names = (await fs.readdir(CONFIG_DIR)).filter(isConfigFile).toSorted(localeCompare);
	return Promise.all(
		names.map(async name => {
			try {
				const content = JSON.parse(await fs.readFile(new URL(name, CONFIG_DIR), "utf8"));
				return { name, content };
			} catch (error) {
				return { name, content: null, error: (error as Error).message };
			}
		})
	);
};

const writeConfig = async (name: string, content: unknown): Promise<void> => {
	const target = new URL(name, CONFIG_DIR);
	const tmp = new URL(name + ".tmp", CONFIG_DIR);
	await fs.writeFile(tmp, JSON.stringify(content, null, "\t") + "\n", "utf8");
	await fs.rename(tmp, target);
};

const changedKeys = (before: unknown, after: unknown): string[] => {
	const a = (before ?? {}) as Record<string, unknown>;
	const b = (after ?? {}) as Record<string, unknown>;
	return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
		k => JSON.stringify(a[k]) !== JSON.stringify(b[k])
	);
};

// #region REPL

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as FunctionConstructor;

/** Evaluates code in the process, with access to globals (MetaConcord, process, ...). */
const evalJs = async (code: string): Promise<string> => {
	type Fn = (...args: unknown[]) => Promise<unknown>;
	const compile = (src: string): Fn | undefined => {
		try {
			return new AsyncFunction(src) as Fn;
		} catch {
			return undefined;
		}
	};
	// the value of the last statement is returned, like a REPL would
	const statements = code.trim().replace(/;\s*$/, "");
	const split = Math.max(statements.lastIndexOf(";"), statements.lastIndexOf("\n"));
	const fn =
		compile(`return (${statements}\n);`) ??
		(split > 0
			? compile(
				`${statements.slice(0, split + 1)}\nreturn (${statements.slice(split + 1)}\n);`
			)
			: undefined) ??
		new AsyncFunction(code);

	// eslint-disable-next-line @typescript-eslint/no-unsafe-call
	const result = await fn();

	return typeof result === "string" ? result : util.inspect(result, { depth: 3, colors: false });
};

type ClientMessage =
	{ type: "js"; code: string } | { type: "bash"; input: string } | { type: "bash:kill" };

class DashboardSession {
	private bash?: ChildProcess;
	private bashAlive = false;

	private readonly conn: WebSocketConnection;
	private readonly user: Session;

	constructor(
		conn: WebSocketConnection,
		user: Session
	) {
		this.conn = conn;
		this.user = user;

		const onLine = (line: LogLine) => this.send({ type: "log", ...line });
		logBuffer.on("line", onLine);
		// the session was only checked at upgrade time, close the socket once it expires
		const expiry = setTimeout(
			() => {
				this.send({ type: "out", mode: "meta", text: "session expired, log in again" });
				conn.close(4001, "session expired");
			},
			// setTimeout tops out at 2^31-1 ms and fires at once past it, sessions last longer
			Math.min(Math.max(0, user.expiresAt - Date.now()), 2 ** 31 - 1)
		);
		conn.on("close", () => {
			clearTimeout(expiry);
			logBuffer.off("line", onLine);
			if (this.bash?.pid && this.bashAlive) {
				try {
					process.kill(-this.bash.pid, "SIGKILL");
				} catch {
					// already gone
				}
			}
		});
		conn.on("message", msg => {
			if (msg.type !== "utf8") return;
			let parsed: ClientMessage;
			try {
				parsed = JSON.parse(msg.utf8Data);
			} catch {
				return;
			}
			this.handle(parsed).catch(error => log.error(error, "dashboard message failed"));
		});
	}

	private send(data: unknown): void {
		if (this.conn.connected) this.conn.sendUTF(JSON.stringify(data));
	}

	private out(mode: string, text: string): void {
		this.send({ type: "out", mode, text });
	}

	private async handle(msg: ClientMessage): Promise<void> {
		if (this.user.expiresAt < Date.now()) {
			this.conn.close(4001, "session expired");
			return;
		}
		switch (msg.type) {
			case "js": {
				if (typeof msg.code !== "string") return;
				log.warn({ login: this.user.login, mode: "js" }, msg.code);
				try {
					this.out("result", await evalJs(msg.code));
				} catch (error) {
					this.out("error", util.inspect(error));
				}
				return;
			}
			case "bash": {
				if (typeof msg.input !== "string") return;
				log.warn({ login: this.user.login, mode: "bash" }, msg.input);
				this.ensureBash().stdin?.write(msg.input + "\n");
				return;
			}
			case "bash:kill": {
				// signal the whole process group so the foreground command dies too,
				// bash exits with it and is respawned on the next input
				if (this.bash?.pid && this.bashAlive) {
					try {
						const pid = this.bash.pid;
						process.kill(-pid, "SIGINT");
						setTimeout(() => {
							if (this.bash?.pid === pid && this.bashAlive)
								process.kill(-pid, "SIGKILL");
						}, 2000);
					} catch {
						// already gone
					}
				}
				return;
			}
		}
	}

	private ensureBash(): ChildProcess {
		if (this.bash && this.bashAlive) return this.bash;
		const child = spawn("bash", ["--norc", "--noprofile"], {
			cwd: process.cwd(),
			env: { ...process.env, TERM: "dumb" },
			stdio: ["pipe", "pipe", "pipe"],
			detached: true, // own process group, see bash:kill
		});
		child.stdout?.on("data", (d: Buffer) => this.out("stdout", d.toString("utf8")));
		child.stderr?.on("data", (d: Buffer) => this.out("stderr", d.toString("utf8")));
		child.on("exit", (code, signal) => {
			this.bashAlive = false;
			this.send({ type: "exit", code: code ?? signal });
		});
		child.on("error", err => this.out("error", `bash failed to start: ${err.message}`));
		this.bash = child;
		this.bashAlive = true;
		return child;
	}
}

// #endregion

const requireAdmin = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
	const session = await getSession(req);
	if (isDashboardAdmin(session)) {
		res.locals.session = session;
		next();
		return;
	}
	if (session) {
		res.status(403).json({ error: `${ADMIN_ROLE} only` });
		return;
	}
	if (req.accepts(["json", "html"]) === "html") {
		res.redirect(`/auth/github?target=self&redirect=${encodeURIComponent(req.path)}`);
	} else {
		res.status(401).json({ error: "not logged in" });
	}
};

export default function dashboard(webApp: WebApp): void {
	const limiter = rateLimit({ keyGenerator: rateLimitKeyGenerator, windowMs: 60_000, limit: 60 });
	const view = path.join(VIEW_DIR, "view.pug");
	const login = path.join(VIEW_DIR, "login.pug");

	webApp.app.get("/", async (req, res) => {
		res.set("Cache-Control", "no-store");
		const session = await getSession(req);
		const admin = isDashboardAdmin(session);
		if (session && !admin) res.status(403);
		res.send(
			pug.renderFile(admin ? view : login, {
				session,
				siteUrl: webApp.config.siteUrl,
				adminTeam: ADMIN_ROLE,
			})
		);
	});

	webApp.app.use("/dashboard/static", express.static(VIEW_DIR, { index: false }));

	webApp.app.get("/dashboard/logs", requireAdmin, (req, res) => {
		res.set("Cache-Control", "no-store");
		res.json(logBuffer.recent(Number(req.query.limit ?? 500)).toArray());
	});

	webApp.app.get("/dashboard/config", requireAdmin, async (_, res) => {
		res.set("Cache-Control", "no-store");
		res.json(await listConfigs());
	});

	webApp.app.put(
		"/dashboard/config/:name",
		limiter,
		requireAdmin,
		express.json({ limit: "1mb" }),
		async (req, res) => {
			const { name } = req.params;
			if (typeof name !== "string") {
				res.status(400).json({ error: "invalid config type" });
				return;
			}
			const session = res.locals.session as Session;
			if (!isConfigFile(name)) {
				res.status(400).json({ error: "invalid config name" });
				return;
			}
			const content = req.body?.content;
			if (typeof content !== "object" || content === null) {
				res.status(400).json({ error: "content must be an object or an array" });
				return;
			}
			let before: unknown;
			try {
				before = JSON.parse(await fs.readFile(new URL(name, CONFIG_DIR), "utf8"));
			} catch {
				before = undefined;
			}
			// a config whose root flips between array and object breaks every consumer of it
			if (
				typeof before === "object" &&
				before !== null &&
				Array.isArray(before) !== Array.isArray(content)
			) {
				const shape = Array.isArray(before) ? "an array" : "an object";
				res.status(400).json({ error: `${name} must stay ${shape}` });
				return;
			}
			await writeConfig(name, content);
			log.warn(
				{ login: session.login, keys: changedKeys(before, content) },
				`config ${name} edited`
			);
			res.json({ name, content });
		}
	);

	webApp.app.post("/dashboard/restart", limiter, requireAdmin, (_, res) => {
		const session = res.locals.session as Session;
		log.warn({ login: session.login }, "restart requested from the dashboard");

		// eslint-disable-next-line unicorn/no-process-exit
		setTimeout(() => process.exit(0), 300);

		res.status(202).json({ ok: true });
	});

	webApp.ws.route("/dashboard/ws", async req => {
		const session = await getSessionFromCookieHeader(req.httpRequest.headers.cookie);
		if (!isDashboardAdmin(session)) {
			req.reject(session ? 403 : 401);
			return;
		}
		if (req.origin !== webApp.config.url && process.env.NODE_ENV !== "development") {
			log.warn(`dashboard ws rejected, bad origin ${req.origin} for ${session.login}`);
			req.reject(403);
			return;
		}
		const conn = req.accept(undefined, req.origin);
		log.info(`dashboard ws opened by ${session.login}`);
		new DashboardSession(conn, session);
	});
}

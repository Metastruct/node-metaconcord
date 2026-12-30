import { Ajv } from "ajv";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import { consoleHub, type ConsoleEvent } from "../app/services/gamebridge/consoleHub.ts";
import type GameBridge from "../app/services/gamebridge/GameBridge.ts";
import ConsolePayload from "../app/services/gamebridge/games/sbox/handlers/ConsolePayload.ts";
import StatsPayload from "../app/services/gamebridge/games/sbox/handlers/StatsPayload.ts";
import requestSchema from "../app/services/gamebridge/games/sbox/handlers/structures/ConsoleRequest.json" with { type: "json" };
import responseSchema from "../app/services/gamebridge/games/sbox/handlers/structures/ConsoleResponse.json" with { type: "json" };
import type SboxConnection from "../app/services/gamebridge/games/sbox/SboxConnection.ts";
import StatsHistory from "../app/services/gamebridge/StatsHistory.ts";

test("sbox Rocket stats retain multicore CPU, byte rates, capacity and server fps", async () => {
	const history = new StatsHistory();
	const server = {
		config: { id: 901 },
		bridge: {
			statsFor(game: string, id: number) {
				assert.equal(game, "sbox");
				assert.equal(id, 901);
				return history;
			},
		},
	} as unknown as SboxConnection;
	const data = {
		cpu: 111.8, memUsed: 1_400_000_000, memMax: 34_000_000_000, netRx: 46_080,
		netTx: 236_544, fps: 39, players: 16, maxPlayers: 123,
	};
	await StatsPayload.handle({ name: "StatsPayload", data }, server);
	assert.equal(server.maxPlayers, 123);
	const { fps, maxPlayers: _max, ...expected } = data;
	assert.deepEqual(history.latest(), { ...expected, tick: fps, t: history.latest()?.t });
	await StatsPayload.handle({ name: "StatsPayload", data: { ...data, cpu: -1 } }, server);
	await StatsPayload.handle({ name: "StatsPayload", data: { ...data, fps: NaN } }, server);
	assert.equal(history.toArray().length, 1);
});

class FakeWs extends EventEmitter {
	connected = true;
	state = "open";
	sent: Array<{ payload: { name: string; data: Record<string, unknown> } }> = [];

	send(raw: string): void {
		this.sent.push(JSON.parse(raw));
	}
}

function makeFakeSboxServer(id: number): { server: SboxConnection; ws: FakeWs } {
	const ws = new FakeWs();
	const server = {
		config: { id, name: `sbox-${id}` },
		wsConnection: ws,
	} as unknown as SboxConnection;
	return { server, ws };
}

async function waitForFirstSent(ws: FakeWs): Promise<void> {
	for (let i = 0; i < 50 && ws.sent.length === 0; i++) {
		await new Promise(resolve => setTimeout(resolve, 5));
	}
}

test("sbox ConsolePayload subscribes, streams replay/live lines, runs commands, and marks reconnects", async () => {
	const id = 901;
	const { server, ws } = makeFakeSboxServer(id);

	// 1. Initialize sends subscribe over the sbox websocket
	await ConsolePayload.initialize(server);
	await waitForFirstSent(ws);
	assert.equal(ws.sent.length, 1);
	assert.deepEqual(ws.sent[0], {
		payload: {
			name: "ConsolePayload",
			data: { action: "subscribe" },
		},
	});

	// 2. Replay batch with color and multi-color parts validates against ConsoleRequest.json
	await ConsolePayload.handle(
		{
			name: "ConsolePayload",
			data: {
				replay: true,
				lines: [
					{ level: "INFO", text: "boot line 1" },
					{ level: "WARN", text: "warn line", color: "ffaa00" },
					{
						level: "INFO",
						text: "[TAG] hello",
						parts: [
							{ text: "[TAG] ", color: "35dba6" },
							{ text: "hello" },
						],
					},
				],
			},
		},
		server
	);

	// 3. Viewer attaches and receives the replay backlog
	const received: ConsoleEvent[] = [];
	const listener = (event: ConsoleEvent) => {
		received.push(event);
	};
	const backlog = consoleHub.attach("sbox", id, listener);
	assert.equal(backlog.length, 3);
	assert.equal(backlog[0]?.text, "boot line 1");
	assert.equal(backlog[1]?.color, "ffaa00");
	assert.equal(backlog[2]?.parts?.length, 2);

	// 4. Live batch streams to attached viewer (without replay flag)
	await ConsolePayload.handle(
		{
			name: "ConsolePayload",
			data: {
				lines: [{ level: "ERROR", text: "live error", color: "ff5555" }],
			},
		},
		server
	);
	assert.equal(received.length, 1);
	assert.equal(received[0]?.type, "lines");
	if (received[0]?.type === "lines") {
		assert.equal(received[0].replay, false);
		assert.equal(received[0].lines[0]?.text, "live error");
	}

	// 5. Command dispatch sends ConsolePayload command with runner attribution
	const fakeBridge = {
		servers: {
			gmod: new Map(),
			minecraft: new Map(),
			sbox: new Map([[id, server]]),
		},
	} as unknown as GameBridge;

	const sent = await consoleHub.command(fakeBridge, "sbox", id, "sqbox_status", "james");
	assert.equal(sent, true);
	assert.deepEqual(ws.sent[1], {
		payload: {
			name: "ConsolePayload",
			data: {
				action: "command",
				command: "sqbox_status",
				runner: "james",
			},
		},
	});

	// 6. Disconnect drops marker; reconnect drops connected marker and re-subscribes
	ws.connected = false;
	ws.state = "closed";
	ws.emit("close");
	const { server: reconnected, ws: ws2 } = makeFakeSboxServer(id);
	await ConsolePayload.initialize(reconnected);
	await waitForFirstSent(ws2);

	assert.deepEqual(ws2.sent[0], {
		payload: {
			name: "ConsolePayload",
			data: { action: "subscribe" },
		},
	});

	const afterReconnect = consoleHub.attach("sbox", id, () => {});
	const markers = afterReconnect.filter(l => l.marker).map(l => l.marker);
	assert.deepEqual(markers, ["disconnected", "connected"]);

	consoleHub.detach("sbox", id, listener);
});

test("sbox ConsoleRequest and ConsoleResponse JSON schemas validate wire payloads strictly", () => {
	const ajv = new Ajv();
	const validateReq = ajv.compile(requestSchema);
	const validateRes = ajv.compile(responseSchema);

	assert.equal(
		validateReq({
			name: "ConsolePayload",
			data: {
				lines: [
					{ level: "INFO", text: "ok" },
					{ level: "ERROR", text: "err", color: "ff5555" },
					{ level: "INFO", text: "multi", parts: [{ text: "a", color: "35dba6" }, { text: "b" }] },
				],
				replay: true,
			},
		}),
		true
	);
	assert.equal(
		validateReq({
			name: "ConsolePayload",
			data: { lines: [{ level: "INFO", text: "ok", extraProp: true }] },
		}),
		false
	);

	assert.equal(validateRes({ action: "subscribe" }), true);
	assert.equal(validateRes({ action: "unsubscribe" }), true);
	assert.equal(validateRes({ action: "command", command: "sqbox_status", runner: "james" }), true);
	assert.equal(validateRes({ action: "invalid" }), false);
});

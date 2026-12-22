import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mock, test } from "node:test";

/** Stands in for the broker connection. */
class FakeClient extends EventEmitter {
	sent: Array<{ topic: string; data: Record<string, unknown>; retain: boolean }> = [];
	subscribe() {}
	end() {}
	publish(topic: string, payload: string, { retain }: { retain: boolean }) {
		this.sent.push({ topic: topic.replace("crosschat/", ""), data: JSON.parse(payload), retain });
	}
	receive(topic: string, data: unknown, retain = false) {
		const payload = typeof data === "string" ? data : JSON.stringify(data);
		this.emit("message", `crosschat/${topic}`, Buffer.from(payload), { retain });
	}
	take() {
		return this.sent.splice(0);
	}
}

let client: FakeClient;
mock.module("mqtt", { exports: { default: { connect: () => (client = new FakeClient()) } } });
const { CrosschatLink } = await import("#/app/services/crosschat/CrosschatLink.ts");
const { OrderedQueue, within } = await import("#lib/orderedQueue");

const setup = () => {
	const link = new CrosschatLink({ serverId: 9, peers: [0, 3, 4, 9], mqtt: { server: "x" } });
	const said: Array<[number, string, string]> = [];
	link.on("say", (server, user, text) => {
		said.push([server, user.name, text]);
	});
	link.connect();
	client.emit("connect");
	return { link, said };
};
const nick = { id: 5, name: "Nick", team: 4002, extra: { discord_id: "1" } };

test("announces itself, then answers other servers with its users", () => {
	const { link } = setup();
	const [status, meta] = client.take();
	assert.equal(status.topic, "state/9/status");
	assert.ok(status.retain && (status.data.started as number) > 1e9);
	assert.equal(meta.topic, "state/9/meta");

	link.setUser(nick);
	assert.deepEqual(client.take(), [], "nobody is there yet");
	client.receive("state/3/status", { started: 5 }, true);
	assert.ok(!link.isOnline(3), "an older version, it ignores us");
	client.receive("state/3/status", { started: 5, peers: [0, 4, 9] }, true);
	const [join] = client.take();
	assert.equal(join.topic, "m/9/3/user");
	assert.deepEqual(join.data, {
		discord_id: "1", cmd: "join", id: 5, name: "Nick", steamid64: "", team: 4002, server: "9", burst: true,
	});
	assert.ok(link.isOnline(3) && !link.isOnline(4) && !link.isOnline(9) && !link.isOnline(77));
});

test("a user joins before the message, changes are sent, repeats are not", () => {
	const { link } = setup();
	client.receive("state/3/status", { started: 5 }, true);
	client.take();
	link.setUser(nick);
	link.say(5, "hi", { msg_id: "7" });
	link.say(5, "not to 3", {}, new Set([4]));
	link.setUser({ ...nick });
	link.setUser({ ...nick, name: "New" });
	link.removeUser(5);
	link.removeUser(5);
	const sent = client.take();
	assert.deepEqual(sent.map(m => m.topic), ["m/9/3/user", "m/9/3/say/5", "m/9/3/user", "m/9/3/user"]);
	assert.deepEqual(sent[1].data, { msg_id: "7", say: "hi" });
	assert.equal(sent[2].data.name, "New");
	assert.equal(sent[3].data.cmd, "leave");
	assert.ok(sent.every(m => !m.retain));
});

test("chat of other servers", () => {
	const { said } = setup();
	client.receive("m/3/9/user", { cmd: "join", id: 1, name: "Early" });
	client.receive("m/3/9/say/1", { say: "offline" });
	client.receive("state/3/status", { started: 5 }, true);
	client.receive("m/3/9/say/1", { say: "unknown user" });
	client.receive("m/3/9/user", { cmd: "join", id: 1, name: "Bob", steamid64: "76561197960265731" });
	client.receive("m/3/9/say/1", { say: "hello" });
	client.receive("m/3/9/say/1", { say: "stored" }, true);
	client.receive("m/3/4/say/1", { say: "not for us" });
	client.receive("m/77/9/say/1", { say: "stranger" });
	for (const bad of ["", "[]", "nope", "{}", '{"say":{}}', '{"say":"  "}', "null"]) {
		for (const topic of ["m/3/9/say/1", "m/3/9/user", "m/3/9/say/x", "state/3/x", "m/3", ""]) {
			client.receive(topic, bad);
		}
	}
	client.receive("m/3/9/user", { cmd: "leave", id: 1 });
	client.receive("m/3/9/say/1", { say: "gone" });
	assert.deepEqual(said, [[3, "Bob", "hello"]]);
});

test("users survive a restart of their server, unless they are gone", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { said } = setup();
	client.receive("state/3/status", { started: 5 }, true);
	client.receive("m/3/9/user", { cmd: "join", id: 1, name: "Bob" });
	client.receive("m/3/9/user", { cmd: "join", id: 2, name: "Eve" });
	client.receive("state/3/status", { started: 0 }, true);
	client.receive("state/3/status", { started: 6 }, true);
	client.receive("m/3/9/user", { cmd: "join", id: 1, name: "Bob" });
	t.mock.timers.tick(9000);
	client.receive("m/3/9/say/1", { say: "back" });
	client.receive("m/3/9/say/2", { say: "ghost" });
	assert.deepEqual(said, [[3, "Bob", "back"]]);
});

test("nothing is sent without a broker, everything is sent again after an outage", () => {
	const { link } = setup();
	client.receive("state/3/status", { started: 5 }, true);
	link.setUser(nick);
	const [first] = client.take();
	client.emit("close");
	assert.ok(!link.isOnline(3));
	link.say(5, "lost");
	assert.deepEqual(client.take(), []);
	client.emit("connect");
	client.receive("state/3/status", { started: 5 }, true);
	const sent = client.take();
	assert.ok((sent[0].data.started as number) > (first.data.started as number));
	assert.equal(sent.at(-1)?.topic, "m/9/3/user");
});

test("OrderedQueue keeps the order and survives errors", async () => {
	const done: string[] = [];
	const queue = new OrderedQueue(() => {
		done.push("error");
	});
	const slow = Promise.withResolvers<string>();
	queue.add(slow.promise, value => void done.push(value));
	queue.add(Promise.reject(new Error("x")), () => {});
	const last = new Promise<void>(resolve => {
		queue.add(Promise.resolve("last"), value => {
			done.push(value);
			resolve();
		});
	});
	slow.resolve("slow");
	await last;
	assert.deepEqual(done, ["slow", "error", "last"]);
	assert.equal(await within(new Promise(() => {}), 5, "late"), "late");
	assert.equal(await within(Promise.resolve(1), 1000, 2), 1);
});

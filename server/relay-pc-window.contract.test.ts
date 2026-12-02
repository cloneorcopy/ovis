import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Machine } from "../shared/machines.ts";
import { openRelayChannel } from "../shared/relay-channel.ts";
import { sign, type RelayDevice } from "../shared/relay-device.ts";
import { JOIN_HOLD_MS } from "./account/join-hold.ts";
import { createListedPc } from "./account/listed-pc.test-helpers.ts";
import { ask } from "./account/pairing.test-helpers.ts";
import { sessionSnapshot, workspaceClose, workspaceCreate } from "./herdr/client.ts";
import { DirectCarrier } from "./relay/direct.ts";
import { loadRelayIdentity } from "./relay/identity.ts";
import { relayClock } from "./relay/session.ts";
import { bounded, deferred, relayConnection, relayDevice, relayFixture, TestClock } from "./relay/test-helpers.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

/** The account helper builds the PC with relayAccountFixture and lists a separate sign-in key. */
async function listedTarget() {
  const clock = new TestClock();
  const epoch = Date.now();
  const time = spyOn(Date, "now").mockImplementation(() => epoch + clock.now());
  cleanup.push(() => time.mockRestore());
  const { fixture, device } = await createListedPc(close => cleanup.push(close), clock);
  clock.advance(JOIN_HOLD_MS);
  const identity = loadRelayIdentity(fixture.stateDir);
  const direct = new DirectCarrier({
    identity, services: fixture.app.context.services, port: fixture.app.port,
    addresses: () => ["127.0.0.1"], preferredPort: 0, peerAllowed: () => true,
  });
  await direct.start();
  cleanup.push(() => direct.stop());
  const offer = { v: 1 as const, server_id: identity.server_id, server_public_key: identity.public_key, relay: "wss://relay.example.test" };
  const signingDevice: RelayDevice = { ...offer, device_id: device.id, private_key: device.keys.privateKey, public_spki: device.publicKey, label: "Laptop" };
  return { offer, signingDevice, device, direct, dial: () => new WebSocket(`ws://127.0.0.1:${direct.port}/v1/ws?v=1`) };
}

test("relay AUTH delegated to the window admits a listed account key as a driving device", async () => {
  const target = await listedTarget();
  // The channel has no usable private key or paired id. The window is the only signer.
  let saved: RelayDevice = { ...target.signingDevice, device_id: null, private_key: target.device.keys.publicKey };
  const channel = await bounded(openRelayChannel(target.offer, {
    accountOpensAll: true, socket: target.dial,
    store: {
      get: async () => saved, update: async (_id, change) => (saved = change(saved)),
      list: async () => [saved], remove: async () => {},
    },
    signAuth: (nonce: Uint8Array, serverId: string) => sign(target.signingDevice, nonce, serverId),
  }));
  cleanup.push(() => channel.close());
  expect([channel.role, channel.device.device_id]).toEqual(["drive", target.device.id]);
});

const routes = "/api/machines/relay/account";
type SignLine = { ready: true } | { id: string; server_id: string; nonce: string };

async function sourceWindow() {
  const target = await listedTarget();
  const closed = deferred<void>();
  const source = relayFixture(false, {
    machines: true, accountService: { url: "off" },
    relayPcSocket: () => {
      const socket = target.dial();
      socket.addEventListener("close", () => closed.resolve());
      return socket;
    },
  });
  cleanup.push(() => source.close());
  const base = `http://127.0.0.1:${source.app.port}`;
  const request = (path: string, method = "GET", body?: unknown) => fetch(`${base}${path}`, {
    method, headers: { origin: base, "content-type": "application/json", "x-herdr-machine": "1", "x-herdr-update": "1" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const openBody = { pc: { ...target.offer, name: "Account desk" }, public_key: target.device.publicKey };
  const open = () => request(`${routes}/open`, "POST", openBody);
  const signs = async () => {
    const response = await request(`${routes}/signs`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-ndjson");
    if (!response.body) throw new Error("No sign stream");
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    cleanup.push(() => reader.cancel());
    let buffer = "";
    const next = async (): Promise<SignLine> => {
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end !== -1) {
          const line: SignLine = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          return line;
        }
        const chunk = await bounded(reader.read());
        if (chunk.done) throw new Error("Sign stream ended");
        buffer += chunk.value;
      }
    };
    expect(await next()).toEqual({ ready: true });
    return { next, reader };
  };
  return { target, source, request, openBody, open, signs, closed };
}

test("only the own window may open and drive a temporary PC; closing the sign stream removes it", async () => {
  const { target, source, request, openBody, open, signs, closed } = await sourceWindow();
  const phone = await relayConnection(source);
  await phone.auth(await relayDevice(source));
  const remoteOpen = await ask(phone, `${routes}/open`, { method: "POST", body: openBody });
  expect([remoteOpen.status, remoteOpen.body.error?.code]).toEqual([403, "own_window_only"]);
  for (const path of ["signs", "sign"] as const) {
    const refused = await ask(phone, `${routes}/${path}`, path === "sign" ? { method: "POST", body: {} } : {});
    expect([refused.status, refused.body.error?.code]).toEqual([403, "own_window_only"]);
  }

  const first = await signs();
  const firstOpen = open();
  const challenge = await first.next();
  if (!("id" in challenge)) throw new Error("Expected a sign challenge");
  expect(challenge.server_id).toBe(target.offer.server_id);
  const second = await signs();
  expect(await second.next()).toEqual(challenge);
  expect(await bounded(first.reader.read())).toMatchObject({ done: true });
  const concurrent = open();
  const signature = await sign(target.signingDevice, Buffer.from(challenge.nonce, "base64url"), challenge.server_id);
  const answer = () => request(`${routes}/sign`, "POST", { id: challenge.id, signature });
  expect((await answer()).status).toBe(204);
  const spent = await answer();
  expect(spent.status).toBe(404);
  expect(await spent.json()).toMatchObject({ error: { code: "unknown_challenge" } });
  const response = await bounded(firstOpen);
  expect(response.status).toBe(200);
  const { machine }: { machine: Machine } = await response.json();
  expect(machine).toMatchObject({ kind: "relay", state: "connected", relay: { server_id: target.offer.server_id }, own_window_drives: true, view_only: true });
  for (const duplicate of [await bounded(concurrent), await open()]) {
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ machine: { id: machine.id } });
  }

  const { workspace } = await workspaceCreate({ cwd: source.stateDir, label: "Window relay before" });
  try {
    const route = `/api/machines/${machine.id}/workspace/rename`;
    const rename = { workspace_id: workspace.workspace_id, label: "Window relay after" };
    const label = async () => (await sessionSnapshot()).workspaces.find(row => row.workspace_id === workspace.workspace_id)?.label;
    const refused = await ask(phone, route, { method: "POST", body: rename });
    expect([refused.status, refused.body.error?.code]).toEqual([403, "read_only"]);
    expect(await label()).toBe("Window relay before");
    expect((await request(route, "POST", rename)).status).toBe(200);
    expect(await label()).toBe("Window relay after");
  } finally { await workspaceClose(workspace.workspace_id); }

  // An ordinary save while the row exists must still leave no registration or key on disk.
  expect((await request(`/api/machines/${machine.id}`, "PATCH", { name: "Temporary" })).status).toBe(200);
  expect(existsSync(join(source.stateDir, "relay-pcs.json"))).toBe(false);
  expect(existsSync(join(source.stateDir, "relay-pcs", `${machine.id}.json`))).toBe(false);

  const clock = new TestClock();
  const scheduled = deferred<void>();
  const originalTimer = relayClock.setTimeout;
  const timer = spyOn(relayClock, "setTimeout").mockImplementation((callback, ms) => {
    if (ms !== 15_000) return originalTimer(callback, ms);
    scheduled.resolve();
    return clock.setTimeout(callback, ms);
  });
  cleanup.push(() => timer.mockRestore());
  await second.reader.cancel();
  await bounded(scheduled.promise);
  clock.advance(14_999);
  const roster = async () => (await (await request("/api/machines")).json() as { machines: Machine[] }).machines.map(row => row.id);
  expect(await roster()).toContain(machine.id);
  clock.advance(1);
  await bounded(closed.promise);
  expect(await roster()).not.toContain(machine.id);
});

test("an unanswered window challenge expires after 20 seconds and the machine starts reconnecting", async () => {
  const { request, open, signs } = await sourceWindow();
  const clock = new TestClock();
  const realTimer = relayClock.setTimeout;
  const timer = spyOn(relayClock, "setTimeout").mockImplementation((callback, ms) =>
    ms === 20_000 ? clock.setTimeout(callback, ms) : realTimer(callback, ms));
  cleanup.push(() => timer.mockRestore());
  const stream = await signs();
  const opening = open();
  const challenge = await stream.next();
  if (!("id" in challenge)) throw new Error("Expected a sign challenge");
  clock.advance(20_000);
  const expired = await request(`${routes}/sign`, "POST", { id: challenge.id, signature: "A".repeat(86) });
  expect(expired.status).toBe(404);
  expect(await expired.json()).toMatchObject({ error: { code: "unknown_challenge" } });
  const response = await bounded(opening);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ machine: { state: "reconnecting", own_window_drives: true } });
});

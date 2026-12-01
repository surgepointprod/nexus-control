import { describe, it, expect, afterEach } from "vitest";
import { BlockParser } from "../src/videohub/protocol.js";
import { VideohubDriver } from "../src/videohub/driver.js";
import { VideohubSimulator } from "../src/videohub/sim.js";

const waitFor = async (fn: () => boolean, ms = 3000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 10)); } };
let cleanup: (() => any)[] = [];
afterEach(async () => { for (const c of cleanup.reverse()) await c(); cleanup = []; });

async function setup(o: { inputs?: number; outputs?: number; ackTimeoutMs?: number; pingMs?: number } = {}) {
  const sim = new VideohubSimulator({ inputs: o.inputs ?? 16, outputs: o.outputs ?? 16 }); const port = await sim.listen(0);
  const vh = new VideohubDriver({ host: "127.0.0.1", port, reconnectMinMs: 50, reconnectMaxMs: 200, ackTimeoutMs: o.ackTimeoutMs ?? 500, pingMs: o.pingMs ?? 10000 });
  vh.start(); cleanup.push(() => sim.close(), () => vh.stop());
  await waitFor(() => vh.state.synced);
  return { sim, vh, port };
}

describe("Videohub protocol parser", () => {
  it("splits blocks across chunk boundaries, CRLF and labels with spaces; ACK/NAK as their own blocks", () => {
    const p = new BlockParser();
    const a = p.feed("PROTOCOL PREAMBLE:\r\nVersion: 2.3\r\n\r\nINPUT LABELS:\n0 VTR 1\n1 Cam");
    expect(a).toEqual([{ header: "PROTOCOL PREAMBLE", lines: ["Version: 2.3"] }]);
    const b = p.feed("era 2  wide\n\nACK\n\nNAK\n\n");
    expect(b).toEqual([{ header: "INPUT LABELS", lines: ["0 VTR 1", "1 Camera 2  wide"] }, { header: "ACK", lines: [] }, { header: "NAK", lines: [] }]);
  });
});

describe("Videohub driver ↔ simulator over TCP", () => {
  it("reads the initial dump: model, sizes, labels, routing, locks", async () => {
    const { vh } = await setup({ inputs: 12, outputs: 10 });
    expect(vh.state.protocolVersion).toBe("2.3");
    expect(vh.state.present).toBe("true");
    expect(vh.state.inputs).toBe(12); expect(vh.state.outputs).toBe(10);
    expect(vh.state.inputLabels[0]).toBe("Input 1"); expect(vh.state.outputLabels[9]).toBe("Output 10");
    expect(vh.state.routing.slice(0, 3)).toEqual([0, 1, 2]);
    expect(vh.state.locks.every((l) => l === "U")).toBe(true);
    expect(vh.status.connected).toBe(true); expect(vh.status.synced).toBe(true);
  });
  it("routes (single and several in one block) and the cache follows the Videohub's status update", async () => {
    const { vh, sim } = await setup();
    await vh.route(7, 2);
    await waitFor(() => vh.state.routing[7] === 2);
    expect(sim.routing[7]).toBe(2);
    await vh.routeMany([{ output: 0, input: 5 }, { output: 1, input: 5 }, { output: 2, input: 6 }]);
    await waitFor(() => vh.state.routing[2] === 6);
    expect(vh.state.routing.slice(0, 3)).toEqual([5, 5, 6]);
    const routeBlocks = sim.received.filter((b) => b.header === "VIDEO OUTPUT ROUTING");
    expect(routeBlocks.at(-1)!.lines).toEqual(["0 5", "1 5", "2 6"]);
  });
  it("rejects out-of-range ports before sending", async () => {
    const { vh, sim } = await setup({ inputs: 4, outputs: 4 });
    const n = sim.received.length;
    await expect(vh.route(4, 0)).rejects.toThrow(/output 5 out of range/);
    await expect(vh.route(0, 9)).rejects.toThrow(/input 10 out of range/);
    expect(sim.received.length).toBe(n);
  });
  it("NAK rejects the request; a Videohub that never ACKs times out", async () => {
    const { vh, sim } = await setup({ ackTimeoutMs: 200 });
    sim.nakAll = true;
    await expect(vh.route(1, 1)).rejects.toThrow(/NAK/);
    sim.nakAll = false; sim.noAck = true;
    await expect(vh.route(1, 1)).rejects.toThrow(/no ACK/);
    expect(vh.status.naks).toBe(1); expect(vh.status.timeouts).toBe(1);
  });
  it("labels: set input + output labels; line breaks cannot break the block", async () => {
    const { vh, sim } = await setup();
    await vh.setLabel("input", 3, "CAM 4\nwide");
    await vh.setLabel("output", 0, "PGM MON");
    await waitFor(() => vh.state.outputLabels[0] === "PGM MON" && vh.state.inputLabels[3] === "CAM 4 wide");
    expect(sim.inputLabels[3]).toBe("CAM 4 wide");
  });
  it("routes made by another panel show up", async () => {
    const { vh, sim } = await setup();
    sim.externalRoute(4, 11);
    await waitFor(() => vh.state.routing[4] === 11);
  });
  it("locks: O for our lock, L for another client's, which blocks their route; force unlock", async () => {
    const { vh, sim, port } = await setup();
    const other = new VideohubDriver({ host: "127.0.0.1", port, reconnectMinMs: 50, ackTimeoutMs: 500 }); other.start(); cleanup.push(() => other.stop());
    await waitFor(() => other.state.synced);
    await vh.setLock(2, "lock");
    await waitFor(() => vh.state.locks[2] === "O" && other.state.locks[2] === "L");
    const before = sim.routing[2];
    await other.route(2, 9); // ACKed, but the locked output does not change
    await new Promise((r) => setTimeout(r, 100));
    expect(sim.routing[2]).toBe(before); expect(other.state.routing[2]).toBe(before);
    await other.setLock(2, "force");
    await waitFor(() => vh.state.locks[2] === "U" && other.state.locks[2] === "U");
  });
  it("reconnects after the connection drops and resyncs", async () => {
    const { vh, sim } = await setup();
    sim.externalRoute(3, 9);
    await waitFor(() => vh.state.routing[3] === 9);
    sim.kick();
    await waitFor(() => !vh.status.connected, 1000);
    await waitFor(() => vh.status.connected && vh.state.synced, 3000);
    expect(vh.state.routing[3]).toBe(9); expect(vh.status.reconnects).toBeGreaterThanOrEqual(1);
  });
  it("PING keep-alive is ACKed; a silent Videohub gets dropped", async () => {
    const { vh, sim } = await setup({ pingMs: 60, ackTimeoutMs: 50 });
    await new Promise((r) => setTimeout(r, 200));
    expect(sim.received.some((b) => b.header === "PING")).toBe(true);
    expect(vh.status.connected).toBe(true);
    sim.noAck = true;
    await waitFor(() => vh.status.error === "Videohub stopped answering PING" || !vh.status.connected, 2000);
  });
  it("reports a refused connection", async () => {
    const sim = new VideohubSimulator(); const port = await sim.listen(0); await sim.close();
    const vh = new VideohubDriver({ host: "127.0.0.1", port, reconnectMinMs: 50 }); vh.start(); cleanup.push(() => vh.stop());
    await waitFor(() => !!vh.status.error);
    expect(vh.status.error).toMatch(/refused/); expect(vh.status.connected).toBe(false);
  });
});

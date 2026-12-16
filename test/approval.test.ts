import assert from "node:assert/strict";
import { test } from "node:test";
import {
  APPROVAL_TTL_MS, ApprovalRequiredError, ApprovalStore, ConfirmRequiredError, ToolRegistry, ToolInputError,
  hashInput, type Tool,
} from "../src/approval.ts";
import { T0 } from "./helpers.ts";

interface SendIn { to: string; body: string }

function sendTool(sent: SendIn[], strong = false): Tool<SendIn, { ok: boolean }> {
  return {
    name: "send_message",
    description: "Sends a message to a customer.",
    sideEffect: "write_external",
    parseInput(raw) {
      const r = raw as Partial<SendIn> | null;
      if (typeof r?.to !== "string" || typeof r.body !== "string") throw new ToolInputError("send_message", "to and body are required");
      return { to: r.to, body: r.body };
    },
    parseOutput(raw) {
      const r = raw as { ok?: unknown };
      if (typeof r?.ok !== "boolean") throw new Error("bad output");
      return { ok: r.ok };
    },
    describe: (i) => `Send "${i.body}" to ${i.to}`,
    ...(strong ? { strong: (i: SendIn) => `Risky send to ${i.to}` } : {}),
    run(i) {
      sent.push(i);
      return { ok: true };
    },
  };
}

const readTool: Tool<{ q: string }, { n: number }> = {
  name: "lookup",
  description: "Looks something up.",
  // The class depends on the input: a lookup is safe unless asked to notify someone.
  sideEffect: (i) => (i.q.startsWith("notify:") ? "write_external" : "read"),
  parseInput: (raw) => ({ q: String((raw as { q?: unknown })?.q ?? "") }),
  parseOutput: (raw) => ({ n: Number((raw as { n?: unknown }).n) }),
  describe: (i) => `Lookup ${i.q}`,
  run: () => ({ n: 1 }),
};

function setup(strong = false, mode: "on" | "log" = "on") {
  const time = { now: T0 };
  const approvals = new ApprovalStore(() => time.now);
  const sent: SendIn[] = [];
  const registry = new ToolRegistry(approvals, mode).register(sendTool(sent, strong)).register(readTool);
  return { time, approvals, sent, registry };
}

const INPUT = { to: "guest-1", body: "Your order is ready." };

test("refuses without a token and states exactly what would be sent", async () => {
  const { registry, sent } = setup();
  await assert.rejects(registry.invoke("send_message", INPUT), (e: unknown) => {
    assert.ok(e instanceof ApprovalRequiredError);
    assert.equal(e.summary, 'Send "Your order is ready." to guest-1');
    return true;
  });
  assert.equal(sent.length, 0);
});

test("runs with a matching token, and the token is single-use", async () => {
  const { registry, sent } = setup();
  const { token } = registry.requestApproval("send_message", INPUT);
  assert.deepEqual(await registry.invoke("send_message", INPUT, { approvalToken: token }), { ok: true });
  await assert.rejects(registry.invoke("send_message", INPUT, { approvalToken: token }), ApprovalRequiredError);
  assert.equal(sent.length, 1);
});

test("different input or a different tool is refused", async () => {
  const { registry, approvals, sent } = setup();
  const { token } = registry.requestApproval("send_message", INPUT);
  await assert.rejects(registry.invoke("send_message", { ...INPUT, body: "Something else." }, { approvalToken: token }), ApprovalRequiredError);
  const other = approvals.request("lookup", INPUT, "x");
  await assert.rejects(registry.invoke("send_message", INPUT, { approvalToken: other.token }), ApprovalRequiredError);
  assert.equal(sent.length, 0);
});

test("key order does not change what an approval covers", () => {
  assert.equal(hashInput({ a: 1, b: { c: 2, d: 3 } }), hashInput({ b: { d: 3, c: 2 }, a: 1 }));
  assert.notEqual(hashInput({ a: 1 }), hashInput({ a: 2 }));
});

test("an approval expires after an hour", async () => {
  const { registry, time, sent } = setup();
  const { token } = registry.requestApproval("send_message", INPUT);
  time.now += APPROVAL_TTL_MS;
  await assert.rejects(registry.invoke("send_message", INPUT, { approvalToken: token }), ApprovalRequiredError);
  assert.equal(sent.length, 0);
});

test("bad input is refused before anything else", async () => {
  const { registry } = setup();
  await assert.rejects(registry.invoke("send_message", { to: 4 }), ToolInputError);
});

test("the side effect can depend on the input", async () => {
  const { registry } = setup();
  assert.deepEqual(await registry.invoke("lookup", { q: "opening hours" }), { n: 1 });
  await assert.rejects(registry.invoke("lookup", { q: "notify:all" }), ApprovalRequiredError);
});

test("output is validated too", async () => {
  const { registry } = setup();
  const bad: Tool<{ q: string }, { n: number }> = { ...readTool, name: "bad_out", run: () => ({ n: 1, extra: true }) as never, parseOutput: () => { throw new Error("bad output"); } };
  registry.register(bad);
  await assert.rejects(registry.invoke("bad_out", { q: "x" }), /bad output/);
});

test("strong confirm: refused outright when nothing can confirm", async () => {
  const { registry, approvals, sent } = setup(true);
  const { token } = approvals.request("send_message", INPUT, "x");
  await assert.rejects(registry.invoke("send_message", INPUT, { approvalToken: token }), ConfirmRequiredError);
  assert.equal(sent.length, 0);
});

test("strong confirm: log mode lets the call through and records it", async () => {
  const { registry, sent } = setup(true, "log");
  const { token } = registry.requestApproval("send_message", INPUT);
  await registry.invoke("send_message", INPUT, { approvalToken: token });
  assert.equal(sent.length, 1);
  assert.deepEqual(registry.unconfirmedLog, [{ toolName: "send_message", summary: "Risky send to guest-1" }]);
});

test("strong confirm: when on, the call waits and runs once after the person confirms", async () => {
  const { registry, sent } = setup(true);
  registry.setConfirmHook((_n, _i, _s) => ({ id: "conf-1", url: "https://confirm.example.test/conf-1" }));
  const first = registry.requestApproval("send_message", INPUT);
  await assert.rejects(registry.invoke("send_message", INPUT, { approvalToken: first.token }), (e: unknown) => {
    assert.ok(e instanceof ConfirmRequiredError);
    assert.equal(e.confirm.id, "conf-1");
    return true;
  });
  assert.equal(sent.length, 0);
  // The confirmation flow comes back with confirmed set. The approval was spent by the first try, so ask again.
  const second = registry.requestApproval("send_message", INPUT);
  await registry.invoke("send_message", INPUT, { approvalToken: second.token, confirmed: true });
  assert.equal(sent.length, 1);
});

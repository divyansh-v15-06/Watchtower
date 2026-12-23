import { Credential } from "mppx";
import { describe, expect, it } from "vitest";
import { wrapHandler } from "../src/plugin.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeAuthHeader(channel: string, amount: string, signature: string): string {
  const credential = Credential.from({
    challenge: {
      id: "chal-1",
      realm: "api.test",
      method: "stellar",
      intent: "channel",
      request: { channel, amount: "1000" },
    },
    payload: { action: "voucher", amount, signature },
  });
  return Credential.serialize(credential);
}

function makeRequest(authHeader?: string): Request {
  const headers: Record<string, string> = {};
  if (authHeader) headers.Authorization = authHeader;
  return new Request("http://localhost/paid-resource", { headers });
}

interface FakeFetchCall {
  url: string;
  body: { channel: string; amount: string; signature: string };
}

function makeFakeFetch(script: Array<{ ok: boolean; status?: number; covered?: string }>) {
  const calls: FakeFetchCall[] = [];
  let i = 0;
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ url: String(url), body });
    const step = script[Math.min(i, script.length - 1)];
    i++;
    if (!step.ok) return new Response("tower error", { status: step.status ?? 500 });
    return new Response(JSON.stringify({ covered: step.covered }), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const okHandler = async () => new Response("paid content", { status: 200 });
const notPaidHandler = async () => new Response("payment required", { status: 402 });

describe("wrapHandler", () => {
  it("forwards an accepted voucher to the tower and clears exposure once acked", async () => {
    const { fetchImpl, calls } = makeFakeFetch([{ ok: true, covered: "1000" }]);
    const listener = wrapHandler(okHandler, { towers: [{ url: "http://tower" }], fetchImpl });

    const res = await listener(makeRequest(makeAuthHeader("CCHANNEL", "1000", "ab12")));
    expect(res.status).toBe(200);
    await sleep(20);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: "http://tower/commitments",
      body: { channel: "CCHANNEL", amount: "1000", signature: "ab12" },
    });
    expect(listener.exposure("CCHANNEL")).toBe(0n);
  });

  it("does not forward when the handler responds 402 (not accepted)", async () => {
    const { fetchImpl, calls } = makeFakeFetch([{ ok: true, covered: "1000" }]);
    const listener = wrapHandler(notPaidHandler, { towers: [{ url: "http://tower" }], fetchImpl });

    await listener(makeRequest(makeAuthHeader("CCHANNEL", "1000", "ab12")));
    await sleep(20);

    expect(calls).toHaveLength(0);
  });

  it("does nothing when the request carries no payment credential", async () => {
    const { fetchImpl, calls } = makeFakeFetch([{ ok: true, covered: "1000" }]);
    const listener = wrapHandler(okHandler, { towers: [{ url: "http://tower" }], fetchImpl });

    await listener(makeRequest());
    await sleep(20);

    expect(calls).toHaveLength(0);
  });

  it("never slows down the paid response, even if the tower is slow", async () => {
    const fetchImpl = (async () => {
      await sleep(200);
      return new Response(JSON.stringify({ covered: "1000" }), { status: 200 });
    }) as typeof fetch;
    const listener = wrapHandler(okHandler, { towers: [{ url: "http://tower" }], fetchImpl });

    const start = Date.now();
    const res = await listener(makeRequest(makeAuthHeader("CCHANNEL", "1000", "ab12")));
    expect(Date.now() - start).toBeLessThan(100);
    expect(res.status).toBe(200);
  });

  it("reports exposure as the uncovered gap and retries on tower failure", async () => {
    const { fetchImpl, calls } = makeFakeFetch([{ ok: false, status: 500 }, { ok: true, covered: "1000" }]);
    const listener = wrapHandler(okHandler, {
      towers: [{ url: "http://tower" }],
      fetchImpl,
      retryDelayMs: 10,
    });

    await listener(makeRequest(makeAuthHeader("CCHANNEL", "1000", "ab12")));
    await sleep(5);
    expect(listener.exposure("CCHANNEL")).toBe(1000n); // first attempt failed

    await sleep(40); // let the retry fire
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(listener.exposure("CCHANNEL")).toBe(0n);
  });

  it("sends only the newest amount, superseding an in-flight older one", async () => {
    const { fetchImpl, calls } = makeFakeFetch([
      { ok: true, covered: "100" },
      { ok: true, covered: "200" },
    ]);
    const listener = wrapHandler(okHandler, { towers: [{ url: "http://tower" }], fetchImpl });

    await listener(makeRequest(makeAuthHeader("CCHANNEL", "100", "sig100")));
    await listener(makeRequest(makeAuthHeader("CCHANNEL", "200", "sig200")));
    await sleep(20);

    expect(calls.at(-1)?.body.amount).toBe("200");
    expect(listener.exposure("CCHANNEL")).toBe(0n);
  });

  it("notifies every configured tower", async () => {
    const a = makeFakeFetch([{ ok: true, covered: "1000" }]);
    const b = makeFakeFetch([{ ok: true, covered: "1000" }]);
    const towers = [{ url: "http://tower-a" }, { url: "http://tower-b" }];
    let n = 0;
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      n++;
      return n % 2 === 1 ? a.fetchImpl(url, init) : b.fetchImpl(url, init);
    }) as typeof fetch;
    const listener = wrapHandler(okHandler, { towers, fetchImpl });

    await listener(makeRequest(makeAuthHeader("CCHANNEL", "1000", "ab12")));
    await sleep(20);

    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(1);
  });
});

import assert from "node:assert/strict";

export const TRANSPORTS = ["REST", "MCP"] as const;
export type Transport = (typeof TRANSPORTS)[number];

const SESSION = "session-1";

/**
 * Puts an MCP server in front of a mock REST shop, so the same test can run over both. It also checks that every
 * request follows UCP's MCP binding. A mock answer that isn't "OK" becomes a JSON-RPC error with the same status.
 */
export function overMcp(rest: typeof fetch): typeof fetch {
  let base = "";
  let connected = false;
  return (async (url: string, init: RequestInit) => {
    if (url.endsWith("/.well-known/ucp")) {
      const res = await rest(url, init);
      if (!res.ok) return res;
      const profile = (await res.json()) as any;
      const [service] = profile.ucp.services["dev.ucp.shopping"];
      base = service.endpoint.replace(/\/$/, "");
      Object.assign(service, { transport: "mcp", endpoint: `${base}/mcp` });
      return Response.json(profile);
    }
    if (!base || !url.startsWith(base)) return rest(url, init);

    assert.deepEqual([url, init.method], [`${base}/mcp`, "POST"], "MCP has one address");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("Accept"), "application/json, text/event-stream");
    const { jsonrpc, id, method, params } = JSON.parse(init.body as string);
    assert.equal(jsonrpc, "2.0");
    if (method === "initialize") {
      const result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } };
      return Response.json({ jsonrpc, id, result }, { headers: { "Mcp-Session-Id": SESSION } });
    }
    assert.deepEqual([headers.get("Mcp-Session-Id"), headers.get("MCP-Protocol-Version")], [SESSION, "2025-11-25"]);
    if (method === "notifications/initialized") {
      connected = true;
      return new Response(null, { status: 202 });
    }
    assert.deepEqual([method, connected], ["tools/call", true]);

    const { meta, id: checkoutId, checkout, catalog, ...rest_ } = params.arguments;
    assert.deepEqual(rest_, {});
    assert.ok(!checkout || !("id" in checkout), "UCP puts the checkout's id beside it, not in it");
    const key = meta["idempotency-key"];
    const path = `/checkout-sessions/${encodeURIComponent(checkoutId)}`;
    const routes: Record<string, [string, string, object?]> = {
      get_product: ["POST", "/catalog/product", catalog],
      create_checkout: ["POST", "/checkout-sessions", checkout],
      get_checkout: ["GET", path],
      update_checkout: ["PUT", path, checkout],
      complete_checkout: ["POST", `${path}/complete`, checkout],
      cancel_checkout: ["POST", `${path}/cancel`, {}],
    };
    if (["complete_checkout", "cancel_checkout"].includes(params.name)) assert.match(key, /^[0-9a-f-]{36}$/);
    const [verb, route, body] = routes[params.name];
    const res = await rest(`${base}${route}`, {
      method: verb,
      headers: { "UCP-Agent": `profile="${meta["ucp-agent"].profile}"`, ...(key ? { "Idempotency-Key": key } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) return Response.json({ jsonrpc, id, error: { code: -32000, message: "Error" } }, { status: res.status });
    const structuredContent = await res.json();
    return Response.json({ jsonrpc, id, result: { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent } });
  }) as unknown as typeof fetch;
}

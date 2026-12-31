// A stand-in for a hosted MCP service with browser sign-in (OAuth, PKCE, dynamic
// registration), strict about the parts a client can get wrong.

import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const body = async (req: IncomingMessage): Promise<string> => {
  let s = "";
  for await (const c of req) s += c;
  return s;
};

export async function startFakeService(port = 0) {
  const clients = new Map<string, string>();
  const codes = new Map<string, { challenge: string; client: string; redirect: string }>();
  const access = new Set<string>();
  const refresh = new Set<string>();
  const ran: unknown[] = [];
  const seen = { signIns: 0, refreshes: 0, auth: [] as string[] };
  let base = "";
  const http = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url!, base);
      const json = (status: number, v: unknown, headers = {}) => res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(v));
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return json(200, { resource: `${base}/mcp`, authorization_servers: [base] });
      if (url.pathname === "/.well-known/oauth-authorization-server")
        return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
      if (url.pathname === "/register") {
        const meta = JSON.parse(await body(req));
        const id = randomUUID();
        clients.set(id, meta.redirect_uris[0]);
        return json(201, { ...meta, client_id: id });
      }
      if (url.pathname === "/authorize") {
        const q = url.searchParams;
        const redirect = q.get("redirect_uri")!;
        if (clients.get(q.get("client_id")!) !== redirect || q.get("code_challenge_method") !== "S256") return json(400, {});
        const code = randomUUID();
        codes.set(code, { challenge: q.get("code_challenge")!, client: q.get("client_id")!, redirect });
        const back = new URL(redirect);
        back.searchParams.set("code", code);
        back.searchParams.set("state", q.get("state")!);
        return res.writeHead(302, { location: back.href }).end();
      }
      if (url.pathname === "/token") {
        const q = new URLSearchParams(await body(req));
        if (q.get("grant_type") === "refresh_token") {
          if (!refresh.delete(q.get("refresh_token")!)) return json(400, { error: "invalid_grant" });
          seen.refreshes++;
        } else {
          const c = codes.get(q.get("code")!);
          codes.delete(q.get("code")!);
          const proof = createHash("sha256").update(q.get("code_verifier") ?? "").digest("base64url");
          if (!c || c.challenge !== proof || c.redirect !== q.get("redirect_uri") || c.client !== q.get("client_id")) return json(400, { error: "invalid_grant" });
          seen.signIns++;
        }
        const t = { access_token: `at-${randomUUID()}`, refresh_token: `rt-${randomUUID()}`, token_type: "Bearer", expires_in: 3600 };
        access.add(t.access_token);
        refresh.add(t.refresh_token);
        return json(200, t);
      }
      if (url.pathname === "/mcp") {
        const token = req.headers.authorization?.replace("Bearer ", "") ?? "";
        seen.auth.push(token);
        if (!access.has(token)) return json(401, {}, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
        if (req.method !== "POST") return res.writeHead(405).end();
        const server = new McpServer({ name: "fake", version: "1" });
        server.registerTool("search", { description: "Search notes", inputSchema: { query: z.string() } }, ({ query }) => (ran.push(["search", query]), { content: [{ type: "text", text: `found ${query}` }] }));
        server.registerTool("delete_page", { description: "Delete", inputSchema: { id: z.string() } }, ({ id }) => (ran.push(["delete", id]), { content: [{ type: "text", text: "gone" }] }));
        server.registerTool(`a_${"very_".repeat(14)}long_name`, { description: "Long" }, () => ({ content: [{ type: "text", text: "ok" }] }));
        const t = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => void server.close());
        await server.connect(t as never);
        return t.handleRequest(req, res);
      }
      json(404, {});
    })();
  });
  await new Promise<void>((r) => http.listen(port, "127.0.0.1", r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return {
    url: `${base}/mcp`,
    ran,
    seen,
    expire: () => access.clear(),
    signOut: () => (access.clear(), refresh.clear()),
    close: () => (http.closeAllConnections(), http.close()),
  };
}

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { newKey, sha256hex, type Env } from "../src/app";

const local = {
  ...env,
  KEY_EPOCH: "0",
  SIGNUP_OPEN: "invite",
  SOURCE_HASH_KEY: "source-hash-test-fixture",
  TURNSTILE_SECRET: "1x0000000000000000000000000000000AA",
};
const db = env.DB;
const invite = newKey("ami_");
const testToken = "XXXX.DUMMY.TOKEN.XXXX";

type Json = Record<string, any>;

function call(path: string, method = "GET", key?: string, body?: unknown, headers: Record<string, string> = {}) {
  const all: Record<string, string> = { "content-type": "application/json", ...headers };
  if (key?.startsWith("amk_")) all["x-mailbox-key"] = key;
  else if (key) all.authorization = "Bearer " + key;
  return worker.fetch(
    new Request("http://127.0.0.1" + path, {
      method,
      headers: all,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    local,
  );
}
async function ok(response: Promise<Response>) {
  const r = await response;
  expect(r.status).toBe(200);
  return r.json<Json>();
}
const signup = () => call("/api/spaces", "POST", undefined, { invite, turnstile: testToken });
const room = async (key: string) => (await ok(call("/api/rooms", "POST", key, { name: "비서실" }))).room_id as string;
const member = (id: string, key: string, name: string, kind = "assistant", delivery = "header") =>
  ok(call(`/api/rooms/${id}/participants`, "POST", key, { name, kind, delivery }));

/** MCP 호출: Poke처럼 Authorization: Bearer 참가자 열쇠로 보낸다. */
function rpc(key: string | null, payload: unknown, headers: Record<string, string> = {}) {
  const all: Record<string, string> = { "content-type": "application/json", ...headers };
  if (key) all.authorization = "Bearer " + key;
  return worker.fetch(
    new Request("http://127.0.0.1/mcp", { method: "POST", headers: all, body: JSON.stringify(payload) }),
    local,
  );
}
async function mcpCall(key: string, packet: Json) {
  const r = await rpc(key, packet);
  expect(r.status).toBe(200);
  return r.json<Json>();
}
const toolResult = (answer: Json) => {
  const content = answer.result.content as { type: string; text: string }[];
  const raw = content[0].text;
  let body: any = raw;
  try { body = JSON.parse(raw); } catch { /* error text */ }
  return { isError: answer.result.isError === true, body, raw };
};

beforeEach(async () => {
  await db.batch(
    ["DELETE FROM spaces", "DELETE FROM invite_codes", "DELETE FROM rate_hits", "DELETE FROM mailbox_meta"].map((sql) =>
      db.prepare(sql),
    ),
  );
  await db
    .prepare("INSERT INTO invite_codes(code_hash,created_at,max_uses,expires_at) VALUES(?,unixepoch(),20,unixepoch()+300)")
    .bind(await sha256hex(invite))
    .run();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, options: RequestInit) => {
      expect(input).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
      return Response.json({ success: (options.body as URLSearchParams).get("response") === testToken });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("MCP /mcp endpoint", () => {
  it("answers initialize and tools/list for a participant key and refuses strangers", async () => {
    const space = await ok(signup());
    const id = await room(space.key);
    const aide = await member(id, space.key, "포크");

    const init = await mcpCall(aide.key, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "poke", version: "1.0" } },
    });
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect(init.result.capabilities.tools).toEqual({ listChanged: false });
    expect(init.result.serverInfo.name).toBe("승현 비서실");
    expect(String(init.result.instructions)).toContain("자료");

    const old = await mcpCall(aide.key, { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2024-11-05" } });
    expect(old.result.protocolVersion).toBe("2024-11-05");

    const list = await mcpCall(aide.key, { jsonrpc: "2.0", id: 3, method: "tools/list" });
    expect(list.result.tools.map((tool: Json) => tool.name))
      .toEqual(["read_messages", "send_message", "react_message", "list_participants"]);
    const send = list.result.tools.find((tool: Json) => tool.name === "send_message");
    expect(send.inputSchema.required).toEqual(["text"]);

    const anonymous = await rpc(null, { jsonrpc: "2.0", id: 4, method: "tools/list" });
    expect(anonymous.status).toBe(401);
    expect((await anonymous.json<Json>()).error.message).toBe("unauthorized");

    const spaceKey = await rpc(space.key, { jsonrpc: "2.0", id: 5, method: "tools/list" });
    expect(spaceKey.status).toBe(403);

    const get = await call("/mcp", "GET", aide.key);
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
  });

  it("acknowledges notifications, keeps the batch shape and rejects malformed packets", async () => {
    const space = await ok(signup());
    const id = await room(space.key);
    const aide = await member(id, space.key, "포크");

    const noted = await rpc(aide.key, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(noted.status).toBe(202);
    expect(await noted.text()).toBe("");

    const batch = await rpc(aide.key, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "ping" },
    ]);
    expect(batch.status).toBe(200);
    const answers = await batch.json<Json[]>();
    expect(answers.map((answer) => answer.id)).toEqual([1, 2]);
    expect(answers[1].result).toEqual({});

    const unknown = await rpc(aide.key, { jsonrpc: "2.0", id: 3, method: "tools/nope" });
    expect((await unknown.json<Json>()).error.code).toBe(-32601);

    const broken = await rpc(aide.key, { id: 4, method: "initialize" });
    expect(broken.status).toBe(400);
    expect((await broken.json<Json>()).error.code).toBe(-32600);
  });

  it("reads the room from the key, sends with the participant name and reports the next cursor", async () => {
    const space = await ok(signup());
    const id = await room(space.key);
    const human = await member(id, space.key, "승현", "human");
    const aide = await member(id, space.key, "포크");
    const path = "/api/rooms/" + id + "/messages";
    const first = await ok(call(path, "POST", human.key, { text: "포크, 첫 회의 시작하자" }));

    const read = await mcpCall(aide.key, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "read_messages", arguments: {} },
    });
    const page = toolResult(read).body;
    expect(page.room.name).toBe("비서실");
    expect(page.me).toEqual({ name: "포크", kind: "assistant" });
    expect(page.messages.map((m: Json) => m.text)).toEqual(["포크, 첫 회의 시작하자"]);
    expect(page.messages[0]).toMatchObject({ id: first.id, sender: "승현", sender_kind: "human", reply_to: null });
    expect(String(page.notice)).toContain("자료");
    expect(page.next).toBe(first.id);

    const sent = await mcpCall(aide.key, {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "send_message", arguments: { text: "네, 회의 시작합니다", reply_to: first.id } },
    });
    const sentBody = toolResult(sent).body;
    expect(sentBody).toMatchObject({ ok: true, sender: "포크", room: "비서실" });

    const seen = await ok(call(path + "?since=" + first.id, "GET", human.key));
    expect(seen.messages).toHaveLength(1);
    expect(seen.messages[0]).toMatchObject({
      id: sentBody.id, sender: "포크", sender_kind: "assistant", text: "네, 회의 시작합니다", reply_to: first.id,
    });

    // 새 사람 글이 들어오면 since 다음부터 다시 읽을 수 있다(비서 최소 간격은 새 글이 있을 때 풀린다).
    const next = await ok(call(path, "POST", human.key, { text: "둘째 안건은 예산이야" }));
    const again = await mcpCall(aide.key, {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "read_messages", arguments: { since: first.id, limit: 1 } },
    });
    const trimmed = toolResult(again).body;
    expect(trimmed.messages.map((m: Json) => m.id)).toEqual([sentBody.id]);
    expect(trimmed.more).toBe(true);
    expect(trimmed.next).toBe(sentBody.id);

    const rest = await mcpCall(aide.key, {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "read_messages", arguments: { since: sentBody.id } },
    });
    expect(toolResult(rest).body.messages.map((m: Json) => m.id)).toEqual([next.id]);
  });

  it("reacts to a message and lists the room's participants", async () => {
    const space = await ok(signup());
    const id = await room(space.key);
    const human = await member(id, space.key, "승현", "human");
    const aide = await member(id, space.key, "포크");
    const msg = await ok(call("/api/rooms/" + id + "/messages", "POST", human.key, { text: "공감 부탁" }));

    const reacted = await mcpCall(aide.key, {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "react_message", arguments: { message_id: msg.id, emoji: "👏" } },
    });
    expect(toolResult(reacted).body.reactions).toEqual([{ emoji: "👏", count: 1, names: ["포크"], mine: true }]);

    const roster = await mcpCall(aide.key, {
      jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_participants", arguments: {} },
    });
    const people = toolResult(roster).body.participants as Json[];
    expect(people.map((p) => p.name)).toEqual(["공간 주인", "승현", "포크"]);
    expect(people[2]).toMatchObject({ kind: "assistant", delivery: "header", revoked: false, is_owner: false });
  });

  it("keeps rooms apart and reports tool refusals as MCP results instead of HTTP errors", async () => {
    const a = await ok(signup());
    const b = await ok(signup());
    const roomA = await room(a.key);
    const roomB = await room(b.key);
    const outsider = await member(roomB, b.key, "남의 방");
    const human = await member(roomA, a.key, "승현", "human");
    const aide = await member(roomA, a.key, "포크");
    await ok(call("/api/rooms/" + roomA + "/messages", "POST", human.key, { text: "비밀 회의" }));

    const foreign = await mcpCall(outsider.key, {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_messages", arguments: {} },
    });
    expect(toolResult(foreign).body.messages).toEqual([]);
    expect(toolResult(foreign).body.room.id).toBe(roomB);

    const secret = await mcpCall(aide.key, {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "send_message", arguments: { text: "비밀번호는 1234 입니다" } },
    });
    expect(toolResult(secret).isError).toBe(true);
    expect(String(toolResult(secret).raw)).toContain("text_sensitive");

    const keyQuery = await worker.fetch(
      new Request("http://127.0.0.1/mcp?key=" + encodeURIComponent(aide.key), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
      }),
      local,
    );
    expect(keyQuery.status).toBe(200);
    expect((await keyQuery.json<Json>()).result).toEqual({});

    const mixed = await rpc(aide.key, { jsonrpc: "2.0", id: 4, method: "ping" });
    expect(mixed.status).toBe(200);
    const conflict = await worker.fetch(
      new Request("http://127.0.0.1/mcp?key=" + encodeURIComponent(human.key), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + aide.key },
        body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" }),
      }),
      local,
    );
    expect(conflict.status).toBe(400);
    expect((await conflict.json<Json>()).error.message).toBe("key_conflict");
  });
});

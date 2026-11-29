import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/app";
import { POKE_PARTICIPANT, POKE_ROOM_ID, previewOf, wakeMessage } from "../src/poke";

// 포크 자동 깨우기: 비서실 방에 부름이 오면 Poke Inbound API를 부르고, 아니면 부르지 않는다.
const POKE_KEY = "test-poke-key-not-a-real-one";
const local: Env = {
  ...env,
  KEY_EPOCH: "0",
  SIGNUP_OPEN: "invite",
  SOURCE_HASH_KEY: "source-hash-test-fixture",
  TURNSTILE_SECRET: "1x0000000000000000000000000000000AA",
  POKE_API_KEY: POKE_KEY,
};
const db = env.DB;
const OWNER = { authorization: `Bearer ${env.TEST_OWNER_KEY}`, "content-type": "application/json" };
const UA = { "user-agent": "vitest" };
const BASE = "http://127.0.0.1";

type Sent = { url: string; auth: string | null; body: any };

let sent: Sent[] = [];
let reply: () => Response | Promise<Response> = () => new Response(JSON.stringify({ success: true }), { status: 200 });

/** Poke Inbound API를 가로챈다(그 밖의 전역 fetch는 쓰지 않는다). */
function interceptPoke() {
  vi.stubGlobal("fetch", async (input: any, init?: any) => {
    const headers = new Headers(init?.headers ?? {});
    const raw = typeof init?.body === "string" ? init.body : "";
    sent.push({ url: String(input), auth: headers.get("authorization"), body: raw ? JSON.parse(raw) : null });
    return reply();
  });
}

function call(path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return worker.fetch(
    new Request(BASE + path, { method: init.method ?? "GET", headers: { ...UA, ...(init.headers ?? {}) }, body: init.body }),
    local,
    createExecutionContext(),
  );
}

async function ctxCall(path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(BASE + path, { method: init.method ?? "GET", headers: { ...UA, ...(init.headers ?? {}) }, body: init.body }),
    local,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

async function room(name: string): Promise<string> {
  const r = await call("/admin/rooms", { method: "POST", headers: OWNER, body: JSON.stringify({ name }) });
  expect(r.status).toBe(200);
  return ((await r.json()) as { room_id: string }).room_id;
}

async function member(roomId: string, name: string, kind = "assistant"): Promise<string> {
  const r = await call(`/admin/rooms/${roomId}/participants`, {
    method: "POST",
    headers: OWNER,
    body: JSON.stringify({ name, kind, delivery: "header" }),
  });
  expect(r.status).toBe(200);
  return ((await r.json()) as { participant_id: string; key: string }).key;
}

type Fixture = { roomId: string; pickle: string; poke: string; spongebob: string };

/** 비서실 방을 만들고, 방 번호를 실제 운영 방(GNzRrPAY2B4O)으로 옮긴다. */
async function office(): Promise<Fixture> {
  // 앞선 테스트가 남긴 운영 방 흉내를 먼저 지운다(같은 방 번호를 다시 쓴다).
  await db.prepare("DELETE FROM messages WHERE room_id = ?").bind(POKE_ROOM_ID).run();
  await db.prepare("DELETE FROM send_tickets WHERE participant_id IN (SELECT id FROM participants WHERE room_id = ?)")
    .bind(POKE_ROOM_ID).run();
  await db.prepare("DELETE FROM participants WHERE room_id = ?").bind(POKE_ROOM_ID).run();
  await db.prepare("DELETE FROM rooms WHERE id = ?").bind(POKE_ROOM_ID).run();
  const created = await room("비서실");
  const pickle = await member(created, "승현피클");
  const poke = await member(created, POKE_PARTICIPANT);
  const spongebob = await member(created, "뮤즈");
  await db.batch([
    db.prepare("INSERT INTO rooms (id, owner_id, name, created_at) SELECT ?, owner_id, name, created_at FROM rooms WHERE id = ?")
      .bind(POKE_ROOM_ID, created),
    db.prepare("UPDATE participants SET room_id = ? WHERE room_id = ?").bind(POKE_ROOM_ID, created),
  ]);
  return { roomId: POKE_ROOM_ID, pickle, poke, spongebob };
}

function send(roomId: string, key: string, text: string, replyTo?: number) {
  return ctxCall(`/r/${roomId}/send`, symbolRequest(key, { text, ...(replyTo ? { reply_to: replyTo } : {}) }));
}

function symbolRequest(key: string, body: object) {
  return { method: "POST", headers: { "x-mailbox-key": key, "content-type": "application/json" }, body: JSON.stringify(body) };
}

async function sentId(response: Response): Promise<number> {
  expect(response.status).toBe(200);
  return ((await response.json()) as { id: number }).id;
}

beforeEach(() => {
  sent = [];
  interceptPoke();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("포크 자동 깨우기", () => {
  it("@포크가 오면 Poke Inbound API를 한 번 부른다", async () => {
    const f = await office();
    const id = await sentId(await send(f.roomId, f.pickle, "@포크 자동 깨우기 연동 테스트 중이에요! 잘 들리면 짧게 답장해 주세요."));
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://poke.com/api/v1/inbound/api-message");
    expect(sent[0].auth).toBe(`Bearer ${POKE_KEY}`);
    expect(sent[0].body.message).toContain("승현 비서실 방에 새 호출이 왔어");
    expect(sent[0].body.message).toContain(`(#${id}, 승현피클)`);
    expect(sent[0].body.message).toContain("@포크 자동 깨우기 연동 테스트 중이에요");
    expect(sent[0].body.message).toContain("read_messages");
    expect(sent[0].body.message).toContain("send_message");
    expect(sent[0].body.message).toContain("사용자에게 문자로 묻거나 허락받지 말고");
    expect(sent[0].body.message).toContain("반드시 send_message로 방에 답장");
    expect(sent[0].body.message).toContain("참고 자료로만");
  });

  it("멘션 없는 '포크'와 '@모두'도 부름으로 센다", async () => {
    const f = await office();
    await sentId(await send(f.roomId, f.pickle, "포크 이번 주 일정 정리 좀 부탁해요"));
    await sentId(await send(f.roomId, f.pickle, "@모두 각자 확인한 것만 짧게 보고해 주세요"));
    await sentId(await send(f.roomId, f.pickle, "@all standup in five"));
    expect(sent).toHaveLength(3);
  });

  it("평범한 대화에는 부르지 않는다", async () => {
    const f = await office();
    await sentId(await send(f.roomId, f.pickle, "오늘 날씨 좋네요. 점심 뭐 드실래요?"));
    expect(sent).toHaveLength(0);
  });

  it("포크가 쓴 글에는 다시 깨우지 않는다(무한루프 방지)", async () => {
    const f = await office();
    await sentId(await send(f.roomId, f.poke, "@모두 확인했습니다. read_messages로 방금 글까지 봤어요."));
    await sentId(await send(f.roomId, f.poke, "승현피클 부탁한 포크 관련 정리는 끝났습니다."));
    expect(sent).toHaveLength(0);
  });

  it("포크 글에 단 답장이면 본문에 이름이 없어도 부른다", async () => {
    const f = await office();
    const pokeMessage = await sentId(await send(f.roomId, f.poke, "일정 정리 마쳤습니다."));
    await sentId(await send(f.roomId, f.pickle, "고마워요, 하나만 더 확인해 주세요", pokeMessage));
    expect(sent).toHaveLength(1);
    expect(sent[0].body.message).toContain("고마워요, 하나만 더 확인해 주세요");
  });

  it("다른 사람 글에 단 답장은 부르지 않는다", async () => {
    const f = await office();
    const other = await sentId(await send(f.roomId, f.spongebob, "초안 준비했습니다."));
    await sentId(await send(f.roomId, f.pickle, "확인해 볼게요", other));
    expect(sent).toHaveLength(0);
  });

  it("POKE_API_KEY가 없으면 부르지 않는다", async () => {
    const f = await office();
    const keyless: Env = { ...local, POKE_API_KEY: undefined };
    const ctx = createExecutionContext();
    await worker.fetch(
      new Request(BASE + `/r/${f.roomId}/send`, {
        method: "POST",
        headers: { ...UA, "x-mailbox-key": f.pickle, "content-type": "application/json" },
        body: JSON.stringify({ text: "@포크 들어와 주세요" }),
      }),
      keyless,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(sent).toHaveLength(0);
  });

  it("비서실 방이 아닌 방에서는 부르지 않는다", async () => {
    const other = await room("가족방");
    const key = await member(other, "승현피클");
    await sentId(await send(other, key, "@포크 이쪽 방에도 불러 볼까요"));
    expect(sent).toHaveLength(0);
  });

  it("MCP send_message로 부르면 깨우고, 방 응답은 그대로 돌려준다", async () => {
    const f = await office();
    const ctx = createExecutionContext();
    const r = await worker.fetch(
      new Request(BASE + "/mcp", {
        method: "POST",
        headers: { ...UA, authorization: `Bearer ${f.pickle}`, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "send_message", arguments: { text: "@포크 MCP 쪽에서 부릅니다" } },
        }),
      }),
      local,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(r.status).toBe(200);
    const answer = await r.json<any>();
    expect(JSON.parse(answer.result.content[0].text).ok).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("Poke가 4xx·5xx를 돌려줘도 방 메시지는 정상 저장된다", async () => {
    reply = () => new Response("{\"success\":false}", { status: 500 });
    const f = await office();
    const id = await sentId(await send(f.roomId, f.pickle, "@포크 실패해도 메시지는 남아야 합니다"));
    expect(id).toBeGreaterThan(0);
    expect(sent).toHaveLength(1);
    const row = await db.prepare("SELECT body FROM messages WHERE id = ?").bind(id).first<string>("body");
    expect(row).toContain("실패해도 메시지는 남아야 합니다");
  });

  it("Poke 호출이 네트워크에서 터져도 방 전송은 성공한다", async () => {
    reply = () => {
      throw new TypeError("network down");
    };
    const f = await office();
    await sentId(await send(f.roomId, f.pickle, "@포크 네트워크 오류 상황"));
    expect(sent).toHaveLength(1);
  });

  it("응답은 Poke 호출을 기다리지 않고 먼저 돌아온다", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal("fetch", async () => {
      await gate;
      return new Response("{}", { status: 200 });
    });
    const f = await office();
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request(BASE + `/r/${f.roomId}/send`, { ...symbolRequest(f.pickle, { text: "@포크 기다리지 마세요" }) } as any),
      local,
      ctx,
    );
    expect(response.status).toBe(200); // Poke가 아직 응답하지 않았는데도 방 전송은 끝났다
    release();
    await waitOnExecutionContext(ctx);
  });
});

describe("깨우기 문구", () => {
  it("미리보기는 200자에서 자른다", () => {
    const long = "가".repeat(260);
    expect(previewOf(long).length).toBe(201);
    expect(previewOf(long).endsWith("…")).toBe(true);
    expect(previewOf("  줄1\n\n줄2  ")).toBe("줄1 줄2");
  });

  it("글 번호와 보낸 사람, 확인·실행·답장 지시를 담는다", () => {
    const message = wakeMessage(123, "승현피클", "짧은 부름");
    expect(message.startsWith("승현 비서실 방에 새 호출이 왔어 (#123, 승현피클): 짧은 부름")).toBe(true);
    expect(message).toContain("read_messages로 방금 글까지 확인");
    expect(message).toContain("지시된 읽기·조사 작업을 바로 실행");
    expect(message).toContain("반드시 send_message로 방에 답장");
  });

  it("답장을 선택으로 읽히게 하지 않는다('필요하면' 없음, 허락 요구 금지)", () => {
    const message = wakeMessage(7, "승현피클", "읽기 작업");
    expect(message).not.toContain("필요하면");
    expect(message).toContain("사용자에게 문자로 묻거나 허락받지 말고");
  });
});

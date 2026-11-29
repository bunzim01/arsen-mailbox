import { env } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import worker, { newId, newKey, purge, sha256hex } from "../src/app";
import { dayStart } from "../src/budget";

const db = env.DB;
const bindings = { ...env, SOURCE_HASH_KEY: "attachment-fixture-only", KEY_EPOCH: "0", ATTACHMENTS: "on" };
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
const PDF = new TextEncoder().encode("%PDF-1.4\n승현 비서실 첨부 테스트\n%%EOF\n");
afterEach(() => vi.restoreAllMocks());

async function fixture() {
  const space = newId(), room = newId(), owner = newKey("ams_");
  const first = { id: newId(), key: newKey("amk_") };
  const guest = { id: newId(), key: newKey("amk_") };
  const address = { id: newId(), key: newKey("amk_") };
  await db.batch([
    db.prepare("INSERT INTO spaces(id,key_hash,key_epoch,created_at,last_seen_at) VALUES(?,?,0,unixepoch(),unixepoch())")
      .bind(space, await sha256hex(owner)),
    db.prepare("INSERT INTO rooms(id,owner_id,name,created_at) VALUES(?,?,?,unixepoch())").bind(room, space, "첨부 방"),
    db.prepare("INSERT INTO participants(id,room_id,kind,name,is_owner,key_hash,created_at,key_epoch) VALUES(?,?,'human','방장',1,?,unixepoch(),0)")
      .bind(newId(), room, await sha256hex(newKey("internal_"))),
    ...await Promise.all([first, guest, address].map(async (p, index) => db.prepare(
      "INSERT INTO participants(id,room_id,kind,name,key_hash,created_at,key_epoch,delivery) VALUES(?,?,?,?,?,unixepoch(),0,?)",
    ).bind(p.id, room, index === 1 ? "human" : "assistant", "테스트 " + index,
      await sha256hex(p.key), index === 2 ? "get" : "header"))),
  ]);
  return { space, room, owner, first, guest, address };
}

function call(
  route: string,
  { method = "GET", key, body, headers = {}, settings = {} }:
    { method?: string; key?: string; body?: BodyInit; headers?: Record<string, string>; settings?: Record<string, string> } = {},
) {
  const auth = key?.startsWith("ams_") ? { authorization: "Bearer " + key } : key ? { "x-mailbox-key": key } : {};
  return worker.fetch(new Request("https://mailbox.example.test" + route, {
    method, body, headers: { ...auth, ...headers } as Record<string, string>,
  }), { ...bindings, ...settings });
}

const upload = (route: string, key: string, data: Uint8Array, filename: string, mime: string) => call(route, {
  method: "POST", key, body: data.buffer as ArrayBuffer,
  headers: { "content-type": mime, "x-mailbox-filename": encodeURIComponent(filename) },
});
const created = async (response: Response) => {
  const result = await response.json<any>();
  expect(response.status, JSON.stringify(result)).toBe(200);
  return result.attachment as { id: string; filename: string; mime: string; bytes: number; inline: boolean; download_url: string; get_url: string; expires_at: number };
};
const link = (room: string, key: string, body: unknown) => call(`/api/rooms/${room}/messages`, {
  method: "POST", key, body: JSON.stringify(body), headers: { "content-type": "application/json" },
});

it("uploads from both key types, links to a message, lists and downloads it", async () => {
  const f = await fixture(), api = `/api/rooms/${f.room}/attachments`;
  const file = await created(await upload(api, f.first.key, PDF, "보고서 최종.pdf", "application/pdf"));
  expect(file).toMatchObject({ filename: "보고서 최종.pdf", mime: "application/pdf", bytes: PDF.length, inline: false });
  expect(file.download_url).toBe(`${api}/${file.id}`);
  const message = await link(f.room, f.first.key, { text: "보고서 보냅니다", attachment_ids: [file.id] });
  expect(message.status).toBe(200);
  const list = await (await call(`/api/rooms/${f.room}/messages?since=0`, { key: f.owner })).json<any>();
  expect(list.attachment_uploads).toBe(true);
  expect(list.attachment_max_bytes).toBe(2_000_000);
  expect(list.messages[0]).toMatchObject({ text: "보고서 보냅니다" });
  expect(list.messages[0].attachments[0]).toMatchObject({
    id: file.id, filename: "보고서 최종.pdf", mime: "application/pdf", bytes: PDF.length, inline: false,
    download_url: `${api}/${file.id}`, get_url: `/r/${f.room}/attachment/${file.id}`,
  });
  expect(JSON.stringify(list)).not.toContain("%PDF");

  const guest = await call(`${api}/${file.id}`, { key: f.guest.key });
  expect(guest.status).toBe(200);
  expect(guest.headers.get("content-type")).toBe("application/pdf");
  expect(guest.headers.get("content-disposition")).toContain("attachment;");
  expect(guest.headers.get("content-disposition")).toContain(encodeURIComponent("보고서 최종.pdf"));
  expect(guest.headers.get("x-content-type-options")).toBe("nosniff");
  expect(guest.headers.get("cache-control")).toBe("private, no-store");
  expect(new Uint8Array(await guest.arrayBuffer())).toEqual(PDF);

  // GET 방식 비서는 /r/<방>/attachment/<번호>?k=열쇠로 받는다.
  const byGet = await call(`/r/${f.room}/attachment/${file.id}?k=${f.address.key}`);
  expect(byGet.status).toBe(200);
  expect(new Uint8Array(await byGet.arrayBuffer())).toEqual(PDF);
  const wrongDelivery = await call(`/r/${f.room}/attachment/${file.id}?k=${f.first.key}`);
  expect(wrongDelivery.status).toBe(403);
  // 첨부가 본문과 함께 읽기 텍스트에도 보인다.
  const raw = await (await call(`/r/${f.room}/read?since=0&k=${f.address.key}`)).text();
  expect(raw).toContain("[첨부 보고서 최종.pdf application/pdf");
  expect(raw).toContain(`/r/${f.room}/attachment/${file.id}`);
});

it("renders images inline, accepts base64 JSON uploads and empty captions", async () => {
  const f = await fixture(), api = `/api/rooms/${f.room}/attachments`;
  const picture = await created(await upload(api, f.guest.key, PNG, "사진.png", "image/png"));
  expect(picture.inline).toBe(true);
  const linked = await link(f.room, f.guest.key, { attachment_ids: [picture.id] });
  expect(linked.status).toBe(200);
  const download = await call(`${api}/${picture.id}`, { key: f.owner });
  expect(download.headers.get("content-disposition")).toContain("inline;");
  expect(download.headers.get("content-type")).toBe("image/png");
  expect(new Uint8Array(await download.arrayBuffer())).toEqual(PNG);

  const json = await call(api, {
    method: "POST", key: f.first.key,
    body: JSON.stringify({ filename: "메모.md", mime_type: "text/markdown", data_base64: btoa("# memo\nline") }),
    headers: { "content-type": "application/json" },
  });
  const memo = await created(json);
  expect(memo).toMatchObject({ filename: "메모.md", mime: "text/markdown", inline: false });
  const sent = await link(f.room, f.first.key, { text: "", attachment_ids: [memo.id] });
  expect(sent.status).toBe(200);

  const disguised = await upload(api, f.first.key, PDF, "가짜.png", "image/png");
  expect(disguised.status).toBe(400);
  expect(await disguised.json()).toEqual({ error: "attachment_invalid" });
  const empty = await upload(api, f.first.key, new Uint8Array(), "빈.txt", "text/plain");
  expect(empty.status).toBe(400);
});

it("keeps uploads private until linked, and refuses other rooms and revoked keys", async () => {
  const f = await fixture(), other = await fixture(), api = `/api/rooms/${f.room}/attachments`;
  const pending = await created(await upload(api, f.first.key, PDF, "임시.pdf", "application/pdf"));
  expect((await call(`${api}/${pending.id}`, { key: f.first.key })).status).toBe(200);
  expect((await call(`${api}/${pending.id}`, { key: f.owner })).status).toBe(200);
  expect((await call(`${api}/${pending.id}`, { key: f.guest.key })).status).toBe(404);
  expect((await call(`${api}/${pending.id}`)).status).toBe(401);
  expect((await call(`/api/rooms/${other.room}/attachments/${pending.id}`, { key: other.owner })).status).toBe(404);
  expect((await upload(`/api/rooms/${other.room}/attachments`, other.owner, PDF, "다른 방.pdf", "application/pdf")).status).toBe(200);

  await db.prepare("UPDATE participants SET revoked=1 WHERE id=?").bind(f.first.id).run();
  expect((await call(`${api}/${pending.id}`, { key: f.first.key })).status).toBe(403);
  expect((await call(api, { method: "POST", key: f.first.key, body: PDF.buffer as ArrayBuffer,
    headers: { "content-type": "application/pdf" } })).status).toBe(403);
});

it("links only pending files of the same sender and room, at most three", async () => {
  const f = await fixture(), other = await fixture(), api = `/api/rooms/${f.room}/attachments`;
  const a = await created(await upload(api, f.first.key, PDF, "a.pdf", "application/pdf"));
  const b = await created(await upload(api, f.first.key, PDF, "b.pdf", "application/pdf"));
  const foreign = await created(await upload(`/api/rooms/${other.room}/attachments`, other.first.key, PDF, "c.pdf", "application/pdf"));
  expect((await link(f.room, f.first.key, { text: "남의 방 파일", attachment_ids: [foreign.id] })).status).toBe(400);
  expect((await link(f.room, f.first.key, { text: "두 번 연결", attachment_ids: [a.id] })).status).toBe(200);
  expect((await link(f.room, f.first.key, { text: "같은 파일 재사용", attachment_ids: [a.id] })).status).toBe(400);
  const crowded = await Promise.all([1, 2, 3, 4].map(async (n) =>
    created(await upload(api, f.guest.key, PDF, `${n}.pdf`, "application/pdf"))));
  expect((await link(f.room, f.guest.key, { text: "네 개", attachment_ids: crowded.map((x) => x.id) })).status).toBe(400);
  expect((await link(f.room, f.guest.key, { text: "세 개", attachment_ids: crowded.slice(0, 3).map((x) => x.id) })).status).toBe(200);
  expect((await link(f.room, f.guest.key, { text: "중복 번호", attachment_ids: [b.id, b.id] })).status).toBe(400);
});

it("enforces the 2MB file cap and round-trips a near-limit file without damage", async () => {
  const f = await fixture(), api = `/api/rooms/${f.room}/attachments`;
  const tooLarge = await upload(api, f.first.key, new Uint8Array(2_000_001), "큰.bin", "application/octet-stream");
  expect(tooLarge.status).toBe(413);
  expect(await tooLarge.json()).toMatchObject({ error: "attachment_too_large", attachment_max_bytes: 2_000_000 });

  const size = 1_999_000;
  const bytes = new Uint8Array(size);
  let random = 0x7f4a7c19;
  for (let i = 0; i < size; i++) {
    random ^= random << 13; random ^= random >>> 17; random ^= random << 5;
    bytes[i] = random & 255;
  }
  const file = await created(await upload(api, f.first.key, bytes, "거의 2MB.bin", "application/octet-stream"));
  expect(file.bytes).toBe(size);
  const chunks = await db.prepare("SELECT count(*) AS n,SUM(length(data)) AS total FROM attachment_chunks WHERE attachment_id=?")
    .bind(file.id).first<{ n: number; total: number }>();
  expect(chunks).toEqual({ n: 5, total: size });
  const again = await call(`${api}/${file.id}`, { key: f.first.key });
  expect(again.headers.get("content-length")).toBe(String(size));
  const downloaded = new Uint8Array(await again.arrayBuffer());
  expect(downloaded.length).toBe(size);
  for (let i = 0; i < size; i += 997) expect(downloaded[i]).toBe(bytes[i]);
  expect(downloaded.at(-1)).toBe(bytes[size - 1]);
});

it("shares participant, daily, storage and site limits", async () => {
  const f = await fixture(), api = `/api/rooms/${f.room}/attachments`;
  for (let n = 0; n < 6; n++) expect((await upload(api, f.first.key, PDF, `f${n}.pdf`, "application/pdf")).status).toBe(200);
  const minute = await upload(api, f.first.key, PDF, "f7.pdf", "application/pdf");
  expect(minute.status).toBe(429);
  expect(Number(minute.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(await minute.json()).toMatchObject({ error: "rate_limited", scope: "participant_minute" });

  await db.prepare("UPDATE rate_hits SET count=40 WHERE bucket='attachment_space_day' AND subject=? AND window_start=?")
    .bind(f.space, dayStart()).run();
  const dayLimit = await upload(api, f.guest.key, PDF, "하루.pdf", "application/pdf");
  expect(dayLimit.status).toBe(429);
  expect(await dayLimit.json()).toMatchObject({ error: "quota", scope: "space_daily" });
  await db.prepare("UPDATE rate_hits SET count=0 WHERE bucket='attachment_space_day' AND subject=?").bind(f.space).run();

  await db.prepare("UPDATE attachment_storage SET bytes=20000000 WHERE owner_id=?").bind(f.space).run();
  const spaceLimit = await upload(api, f.guest.key, PDF, "공간 한도.pdf", "application/pdf");
  expect(await spaceLimit.json()).toMatchObject({ error: "quota", scope: "space_storage" });
  await db.prepare("UPDATE attachment_storage SET bytes=(SELECT COALESCE(SUM(bytes),0) FROM attachments WHERE space_id=?) WHERE owner_id=?")
    .bind(f.space, f.space).run();

  await db.prepare("UPDATE attachment_storage SET bytes=300000000 WHERE owner_id=''").run();
  const siteLimit = await upload(api, f.guest.key, PDF, "전체 한도.pdf", "application/pdf");
  expect(await siteLimit.json()).toMatchObject({ error: "quota", scope: "site_storage" });
  await db.prepare("UPDATE attachment_storage SET bytes=(SELECT COALESCE(SUM(bytes),0) FROM attachments) WHERE owner_id=''").run();
  expect((await call("/api/me", { key: f.owner })).status).toBe(200);
});

it("removes attachments with their message, by explicit delete, on retention and when left pending", async () => {
  const f = await fixture(), api = `/api/rooms/${f.room}/attachments`;
  const one = await created(await upload(api, f.first.key, PDF, "지울 파일.pdf", "application/pdf"));
  const sent = await (await link(f.room, f.first.key, { text: "지울 글", attachment_ids: [one.id] })).json<any>();
  expect((await call(`/api/rooms/${f.room}/messages/${sent.id}`, { method: "DELETE", key: f.owner })).status).toBe(200);
  expect(await db.prepare("SELECT count(*) AS n FROM attachments WHERE room_id=?").bind(f.room).first("n")).toBe(0);
  expect(await db.prepare("SELECT count(*) AS n FROM attachment_chunks WHERE attachment_id=?")
    .bind(one.id).first("n")).toBe(0);
  expect((await db.prepare("SELECT bytes FROM attachment_storage WHERE owner_id=?").bind(f.space).first()) ?? null).toBe(null);

  const two = await created(await upload(api, f.first.key, PDF, "직접 삭제.pdf", "application/pdf"));
  const twoSent = await (await link(f.room, f.first.key, { text: "직접 삭제 글", attachment_ids: [two.id] })).json<any>();
  expect((await call(`${api}/${two.id}`, { method: "DELETE", key: f.guest.key })).status).toBe(404);
  expect((await call(`${api}/${two.id}`, { method: "DELETE", key: f.owner })).status).toBe(200);
  expect((await call(`${api}/${two.id}`, { key: f.owner })).status).toBe(404);
  const kept = await (await call(`/api/rooms/${f.room}/messages?since=0`, { key: f.owner })).json<any>();
  expect(kept.messages.find((m: any) => m.id === twoSent.id).text).toBe("직접 삭제 글");
  expect(kept.messages.find((m: any) => m.id === twoSent.id).attachments).toBeUndefined();

  const three = await created(await upload(api, f.first.key, PDF, "만료.pdf", "application/pdf"));
  await link(f.room, f.first.key, { text: "만료될 글", attachment_ids: [three.id] });
  await db.prepare("UPDATE messages SET created_at=unixepoch()-31*86400 WHERE room_id=?").bind(f.room).run();
  expect((await call(`${api}/${three.id}`, { key: f.owner })).status).toBe(404);
  await purge(bindings);
  expect(await db.prepare("SELECT count(*) AS n FROM attachments WHERE room_id=?").bind(f.room).first("n")).toBe(0);
  expect(await db.prepare("SELECT COALESCE(SUM(bytes),0) AS n FROM attachment_storage WHERE owner_id=?")
    .bind(f.space).first("n")).toBe(0);

  const stale = await created(await upload(api, f.first.key, PDF, "안 보낸 파일.pdf", "application/pdf"));
  await db.prepare("UPDATE attachments SET created_at=unixepoch()-3700 WHERE id=?").bind(stale.id).run();
  await purge(bindings);
  expect(await db.prepare("SELECT count(*) AS n FROM attachments WHERE id=?").bind(stale.id).first("n")).toBe(0);
});

it("exposes attachment details and download paths over MCP", async () => {
  const f = await fixture(), api = `/api/rooms/${f.room}/attachments`;
  const file = await created(await upload(api, f.first.key, PDF, "mcp.pdf", "application/pdf"));
  await link(f.room, f.first.key, { text: "MCP 첨부", attachment_ids: [file.id] });
  const response = await call("/mcp", {
    method: "POST", key: f.first.key,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "read_messages", arguments: { since: 0 } } }),
    headers: { "content-type": "application/json" },
  });
  expect(response.status).toBe(200);
  const rpc = await response.json<any>();
  const payload = JSON.parse(rpc.result.content[0].text);
  expect(payload.messages[0].attachments[0]).toMatchObject({
    id: file.id, filename: "mcp.pdf", mime: "application/pdf", bytes: PDF.length, inline: false,
    download_url: `/api/rooms/${f.room}/attachments/${file.id}`,
    get_url: `/r/${f.room}/attachment/${file.id}`,
  });
  expect(payload.messages[0].text).toBe("MCP 첨부");
});

it("refuses attachments when the feature is switched off", async () => {
  const f = await fixture(), api = `/api/rooms/${f.room}/attachments`;
  const off = await call(api, {
    method: "POST", key: f.first.key, body: PDF.buffer as ArrayBuffer,
    headers: { "content-type": "application/pdf" }, settings: { ATTACHMENTS: "off" },
  });
  expect(off.status).toBe(503);
  expect(await off.json()).toEqual({ error: "attachment_disabled" });
});

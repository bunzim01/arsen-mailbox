import { ASSISTANT_DEFAULTS, assistantDefault, DEFAULT_INTERVAL_MINUTES } from "../public/js/assistant-defaults.js";
import {
  allow,
  attachmentId,
  authenticate,
  currentEpoch,
  downloadAttachment,
  EPOCH_NOT_LOWERED,
  exhausted,
  imageMessageId,
  issued,
  json,
  newId,
  newKey,
  nowSeconds,
  participantRoomGuard,
  rateHit,
  readBody,
  readWithTicket,
  SECURITY_HEADERS,
  sendMessage,
  sha256hex,
  sinceOf,
  sourceOf,
  TRUST_NOTICE,
  uploadAttachment,
  uploadImage,
  type Env,
  type Participant,
} from "./app";
import { MAX_DAILY_POST_LIMIT, MAX_ROOM_PARTICIPANTS, MAX_ROOMS, SPACE_LIMITS } from "./brand";
import {
  capStage, DailyCapacity, dayCount, dayStart, estimateBindings, estimatedWrites, roomDeletionCost,
  spaceDailyWriteLimit, spaceRevocationCost, STOP_MUTATIONS, STOP_TRAFFIC, type WriteCost,
} from "./budget";
import { enroll, newRecoveryCodes } from "./enrollment";
import { EXPORT_READ_COST, exportPage } from "./export";
import { cleanName, cleanText, isPreviewBot, LIMITS, Refused } from "./policy";
import { CLOSED_ROOM_OWNER, historyStart, retentionCutoff, retentionGuard } from "./retention";
import { rejectRecentlyDenied, rememberDenied } from "./auth-window";
import { avatarFields, readAvatars } from "./avatars";
import { requireSql, refusal } from "./transaction";
import { spaceLimit, spaceRateError, spaceReadHeadroom, takeParticipantRead, takeSpaceLimit, minute, type SpaceReadUsage } from "./traffic";
import { imageUsageArgs, imageUsageLimits, imageUsageSql, imageUploadsOn, loadImage } from "./images";
import {
  attachmentUsageArgs, attachmentUsageLimits, attachmentUsageSql, attachmentUploadsOn, attachmentView,
} from "./attachments";
import { reactionGeneration, reactionValue, readReactions } from "./reactions";

export async function serveAsset(request: Request, env: Env, url: URL) {
  // Credentials belong only on the API. Never forward headers, search or fragments to asset storage.
  if (request.headers.has("authorization") || request.headers.has("x-mailbox-key") || url.searchParams.has("k"))
    return json({ error: "not_found" }, 404);
  const shell = ["/", "/app", "/app/"].includes(url.pathname) || /^\/(?:app|r)\/[\w-]+\/?$/.test(url.pathname);
  const path = shell ? "/index.html" : url.pathname;
  const asset = await env.ASSETS!.fetch(new Request(url.origin + path, { method: request.method }));
  const headers = new Headers(asset.headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) headers.set(key, value);
  headers.set(
    "content-security-policy",
    "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com; img-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
  );
  const response = new Response(asset.body, { status: asset.status, headers });
  if (path === "/index.html" && request.method === "GET" && asset.ok && env.TURNSTILE_SITEKEY) {
    const sitekey = env.TURNSTILE_SITEKEY;
    return new HTMLRewriter()
      .on('meta[name="turnstile-sitekey"]', { element: (meta) => { meta.setAttribute("content", sitekey); } })
      .transform(response);
  }
  return response;
}

export function apiError(e: unknown) {
  const reason = refusal(e);
  const code = reason?.code;
  const status: Record<string, number> = {
    unauthorized: 401,
    forbidden: 403,
    rate_limited: 429,
    quota: 429,
    not_found: 404,
    signup_closed: 503,
    key_epoch_invalid: 503,
    invalid: 400,
    question_ambiguous: 400,
    image_invalid: 400,
    image_unsupported: 415,
    image_too_large: 413,
    image_dimensions: 413,
    image_disabled: 503,
    attachment_invalid: 400,
    attachment_unsupported: 415,
    attachment_too_large: 413,
    attachment_disabled: 503,
    duplicate: 409,
    policy_changed: 409,
    name_taken: 409,
  };
  const error =
    code === "key_missing"
      ? "unauthorized"
      : code === "preview_refused"
        ? "forbidden"
        : code && Object.hasOwn(status, code)
          ? code
          : "invalid";
  const response = json(
    reason?.retryAfter ? { error, retry_after: reason.retryAfter } : { error },
    reason ? status[error] : 500,
  );
  if (reason?.retryAfter) response.headers.set("retry-after", String(reason.retryAfter));
  return response;
}

async function spaceCredential(request: Request, env: Env, revoke: boolean, deferLimits = false, readCost = 2) {
  const auth = request.headers.get("authorization");
  if (!auth) throw new Refused("unauthorized");
  const source = await sourceOf(request, env);
  const now = nowSeconds();
  const key = /^Bearer (ams_[\w-]{32})$/i.exec(auth)?.[1];
  const hash = key ? await sha256hex(key) : "";
  const credential = key ? "space:" + hash : "";
  rejectRecentlyDenied(env.DB, source, credential, now);
  if (await exhausted(env, "auth_fail", source)) throw new Refused("rate_limited");
  // Only these two revocation routes may match the currently stored key during an explicit maintenance closure.
  const requiredEpoch = revoke && env.KEY_EPOCH === "closed" ? null : await currentEpoch(env);
  const space = await env.DB.prepare(
    "SELECT id,key_epoch,retention_days,retention_rev,request_day,request_count,request_write_estimate,request_minute,request_minute_count" +
    " FROM spaces WHERE key_hash=? AND status='active' AND (? IS NULL OR key_epoch=?)",
  )
    .bind(hash, requiredEpoch, requiredEpoch)
    .first<{ id: string; key_epoch: number; retention_days: number | null; retention_rev: number } & SpaceReadUsage>();
  if (!space) {
    if (!(await allow(env, "auth_fail", source))) {
      rememberDenied(env.DB, source, credential, nowSeconds());
      throw new Refused("rate_limited");
    }
    throw new Refused("forbidden");
  }
  const epoch = space.key_epoch;
  const allocation = spaceDailyWriteLimit(env.SPACE_DAILY_WRITE_LIMIT);
  if (!deferLimits) {
    const read = request.method === "GET" || request.method === "HEAD";
    await takeSpaceLimit(env.DB, space.id, nowSeconds(), true, read ? readCost : 64,
      read || revoke ? STOP_TRAFFIC : STOP_MUTATIONS, allocation, revoke ? "revoke" : undefined);
  }
  const guard = requireSql(
    env.DB,
    "forbidden",
    "EXISTS(SELECT 1 FROM spaces WHERE id=? AND key_hash=? AND key_epoch=? AND status='active') AND " +
      EPOCH_NOT_LOWERED,
    space.id,
    hash,
    epoch,
    epoch,
  );
  const { id, key_epoch, retention_days, retention_rev, ...usage } = space;
  return { id, guard, epoch, allocation, retentionDays: retention_days, retentionRev: retention_rev, usage };
}

type Space = Awaited<ReturnType<typeof spaceCredential>>;
type Body = Record<string, unknown>;

function guestRoomGuard(db: D1Database, who: Participant) {
  return requireSql(db, "forbidden",
    "EXISTS(SELECT 1 FROM participants p JOIN rooms r ON r.id=p.room_id JOIN spaces s ON s.id=r.owner_id" +
      " WHERE p.id=? AND p.room_id=? AND p.key_hash=? AND p.key_epoch=? AND p.revoked=0 AND s.status='active')" +
      " AND " + EPOCH_NOT_LOWERED,
    who.id, who.room_id, who.key_hash, who.key_epoch, who.key_epoch);
}

function roomExport(
  db: D1Database, guards: D1PreparedStatement[], room: string, url: URL, spaceId: string, days: number | null, rev: number,
) {
  const now = nowSeconds();
  return exportPage(db, [...guards, retentionGuard(db, spaceId, days, rev)], room, url,
    retentionCutoff(days, now), sinceOf(url) ?? 0, `${days ?? "permanent"}:${rev}`, now);
}

async function messageActor(request: Request, env: Env, room: string, space?: Space) {
  let who: Participant;
  if (space) {
    const owner = await env.DB.prepare(
      "SELECT p.*,r.name AS room_name,r.owner_id AS space_id,r.owner_id AS room_owner,r.image_revision FROM participants p JOIN rooms r ON r.id=p.room_id" +
        " WHERE r.id=? AND r.owner_id=? AND p.is_owner=1 AND p.revoked=0",
    )
      .bind(room, space.id)
      .first<Participant>();
    if (!owner) throw new Refused("not_found");
    who = { ...owner, ...space.usage, space_guard: space.guard, retention_days: space.retentionDays, retention_rev: space.retentionRev };
  } else {
    who = await authenticate(
      env,
      request,
      room,
      request.headers.get("x-mailbox-key"),
      request.method === "GET" ? "read" : "send",
      true,
    );
    if (!who.space_id) throw new Refused("not_found");
  }
  return who;
}

async function messages(request: Request, env: Env, url: URL, room: string, body: Body, space?: Space) {
  const who = await messageActor(request, env, room, space);
  if (request.method === "GET") {
    const latest = url.searchParams.get("latest");
    const before = url.searchParams.get("before");
    if ((latest !== null && latest !== "1") || (before !== null && !/^[1-9]\d{0,14}$/.test(before)) ||
        ((latest !== null || before !== null) && (who.kind !== "human" || url.searchParams.has("since"))) ||
        (latest !== null && before !== null)) throw new Refused("since_invalid");
    const boundary = latest === "1" ? Number.MAX_SAFE_INTEGER : before === null ? undefined : Number(before);
    const [page, more, , questions, turns, next, previous] = await readWithTicket(env, who, sinceOf(url), false, boundary);
    // 이번 쪽지의 공감 + 공감이 하나라도 바뀌면 달라지는 지문(화면은 지문이 달라졌을 때만 다시 받는다).
    const [reactions, generation] = await Promise.all([
      readReactions(env.DB, room, page.map((m) => m.id), who.id),
      reactionGeneration(env.DB, room),
    ]);
    return json({
      room: { id: room, name: who.room_name, image_revision: who.image_revision },
      retention_days: who.retention_days,
      retention_revision: who.retention_rev,
      me: { id: who.id, name: who.name, kind: who.kind },
      notice: TRUST_NOTICE.join(" "),
      image_uploads: imageUploadsOn(env.IMAGE_UPLOADS),
      image_max_bytes: imageUsageLimits(env).image_max_bytes,
      image_max_edge: imageUsageLimits(env).image_max_edge,
      attachment_uploads: attachmentUploadsOn(env.ATTACHMENTS),
      attachment_max_bytes: attachmentUsageLimits(env).attachment_max_bytes,
      attachment_max_files: attachmentUsageLimits(env).attachment_max_files,
      more,
      next,
      ...(boundary !== undefined ? { previous } : {}),
      questions,
      relay_turns: turns,
      reaction_generation: generation,
      messages: page.map(({ body, ...m }) => ({
        ...m,
        text: body,
        ...(m.attachments?.length ? { attachments: m.attachments.map((a) => attachmentView(room, a)) } : {}),
        reactions: reactions.get(m.id) ?? [],
        relay_label: m.relayed_for ? "사용자가 대신 올림" : null,
      })),
    });
  }
  const id = await sendMessage(
    env,
    who,
    body.text,
    body.reply_to,
    null,
    false,
    body.relayed_for,
    body.attachment_ids,
  );
  return json({ ok: true, id });
}

/** 공간 열쇠(방장)는 방 안의 어떤 글도, 참가자 열쇠는 자기가 쓴 글만 지운다.
 * 답장 참조는 NULL로 풀고, 그 글을 가리키던 이미지·질문 연결도 같은 트랜잭션에서 정리한다.
 * (30일이 지난 글도 보관 기간이 긴 공간에서 조용히 무시되지 않도록 explicit_room_deletion 표시를 쓴다) */
async function deleteMessage(request: Request, env: Env, room: string, messageId: string, space?: Space) {
  const id = imageMessageId(messageId);
  const who = await messageActor(request, env, room, space);
  const db = env.DB;
  const now = nowSeconds();
  const target = await db.prepare(
    "SELECT m.participant_id,EXISTS(SELECT 1 FROM message_images i WHERE i.message_id=m.id) AS has_image," +
      "(SELECT count(*) FROM messages c WHERE c.reply_to=m.id AND c.room_id=m.room_id) AS replies" +
      " FROM messages m WHERE m.id=? AND m.room_id=?",
  )
    .bind(id, room)
    .first<{ participant_id: string; has_image: number; replies: number }>();
  if (!target) throw new Refused("not_found");
  // 참가자는 자기 글만 지울 수 있다(남의 글은 존재 여부를 알리지 않고 403).
  if (!space && target.participant_id !== who.id) throw new Refused("forbidden");
  // 이 글이 사라진 뒤에만 답장·이미지·질문 연결을 손대게 하는 조건(경합에서도 남의 글은 건드리지 않는다).
  const gone = "NOT EXISTS(SELECT 1 FROM messages WHERE id=?1)";
  const cost = 32 + 8 * Number(target.replies) + 12 * Number(target.has_image);
  const scope = spaceLimit(db, who.space_id!, now, Boolean(who.space_guard), cost, STOP_MUTATIONS,
    spaceDailyWriteLimit(env.SPACE_DAILY_WRITE_LIMIT));
  const head = [
    space?.guard ?? guestRoomGuard(db, who),
    retentionGuard(db, who.space_id!, who.retention_days, who.retention_rev),
    ...scope.guards,
    ...scope.updates,
    // 보관 기간이 긴 공간에서 오래된 글도 이번 명시적 삭제는 지나가게 한다(같은 트랜잭션에서 표시를 지운다).
    db.prepare("INSERT OR IGNORE INTO explicit_room_deletion(room_id) VALUES(?1)").bind(room),
  ];
  const remove = db.prepare(
    "DELETE FROM messages WHERE id=?1 AND room_id=?2" + (space ? "" : " AND participant_id=?3") + " RETURNING id",
  ).bind(id, room, ...(space ? [] : [who.id]));
  const removeIndex = head.length;
  const results = await db.batch([
    ...head,
    remove,
    db.prepare("DELETE FROM message_images WHERE message_id=?1 AND room_id=?2 AND " + gone).bind(id, room),
    db.prepare("UPDATE question_targets SET reply_id=NULL WHERE reply_id=?1 AND " + gone).bind(id),
    db.prepare("DELETE FROM question_targets WHERE question_id=?1 AND " + gone).bind(id),
    db.prepare("UPDATE messages SET reply_to=NULL WHERE reply_to=?1 AND room_id=?2 AND " + gone).bind(id, room),
    db.prepare("DELETE FROM explicit_room_deletion WHERE room_id=?1").bind(room),
  ]).catch(e => spaceRateError(db, who.space_id!, now, e));
  if (!results[removeIndex].results.length) throw new Refused("not_found");
  return json({ deleted: true, id });
}

/** 첨부 하나를 지운다. 공간 열쇠(방장)는 방 안의 어떤 첨부든, 참가자 열쇠는 자기가 올린 것만 지운다. */
async function deleteAttachment(request: Request, env: Env, room: string, rawId: string, space?: Space) {
  const id = attachmentId(rawId);
  const who = await messageActor(request, env, room, space);
  const db = env.DB;
  const now = nowSeconds();
  const scope = spaceLimit(db, who.space_id!, now, Boolean(who.space_guard), 14, STOP_MUTATIONS,
    spaceDailyWriteLimit(env.SPACE_DAILY_WRITE_LIMIT));
  const results = await db.batch([
    space?.guard ?? guestRoomGuard(db, who),
    retentionGuard(db, who.space_id!, who.retention_days, who.retention_rev),
    ...scope.guards,
    ...scope.updates,
    db.prepare("DELETE FROM attachments WHERE id=? AND room_id=? AND (?=1 OR created_by=?) RETURNING id")
      .bind(id, room, space ? 1 : 0, who.id),
  ]).catch(e => spaceRateError(db, who.space_id!, now, e));
  if (!results.at(-1)?.results.length) throw new Refused("not_found");
  return json({ deleted: true, id });
}

/** 한 글에 대한 내 공감을 정한다. emoji를 비우면 취소, 같은 이모지를 다시 보내면 토글 취소,
 * 다른 이모지를 보내면 교체다. 공간 열쇠(방장)·참가자 열쇠 모두 같은 규칙을 쓴다. */
export async function setReaction(
  env: Env, who: Participant, room: string, rawId: unknown, rawEmoji: unknown, space?: Space,
) {
  const db = env.DB;
  const now = nowSeconds();
  const id = imageMessageId(typeof rawId === "number" ? String(rawId) : typeof rawId === "string" ? rawId : "");
  const emoji = reactionValue(rawEmoji);
  // 보관 기간이 지난 글(화면에서도 사라진 글)에는 공감을 남길 수 없다.
  const target = await db.prepare("SELECT 1 AS live FROM messages WHERE id=? AND room_id=? AND created_at>?")
    .bind(id, room, retentionCutoff(who.retention_days, now)).first<{ live: number }>();
  if (!target) throw new Refused("not_found");
  const current = await db
    .prepare("SELECT emoji FROM message_reactions WHERE room_id=? AND message_id=? AND participant_id=?")
    .bind(room, id, who.id)
    .first<{ emoji: string }>();
  const remove = emoji === null || current?.emoji === emoji;
  const scope = spaceLimit(db, who.space_id!, now, Boolean(who.space_guard), remove ? 6 : 10, STOP_MUTATIONS,
    spaceDailyWriteLimit(env.SPACE_DAILY_WRITE_LIMIT));
  const statements = [
    space?.guard ?? guestRoomGuard(db, who),
    retentionGuard(db, who.space_id!, who.retention_days, who.retention_rev),
    ...scope.guards,
    ...scope.updates,
  ];
  // 참가자 열쇠는 공감 남기기·지우기를 분당 20회까지 한다(공간 열쇠는 위의 분당 한도가 맡는다).
  if (!who.space_guard) {
    statements.push(requireSql(db, "rate_limited", dayCount + "<?", "react", who.id, minute(now), LIMITS.react[0]));
    statements.push(rateHit(env, "react", who.id, now));
  }
  statements.push(
    remove
      ? db.prepare("DELETE FROM message_reactions WHERE room_id=? AND message_id=? AND participant_id=?")
        .bind(room, id, who.id)
      : db.prepare("INSERT INTO message_reactions(room_id,message_id,participant_id,emoji,created_at) VALUES(?,?,?,?,?)" +
        " ON CONFLICT(room_id,message_id,participant_id)" +
        " DO UPDATE SET emoji=excluded.emoji,created_at=excluded.created_at")
        .bind(room, id, who.id, emoji, new Date(now * 1000).toISOString()),
  );
  await db.batch(statements).catch(e => spaceRateError(db, who.space_id!, now, e));
  // 화면과 안내는 저장된 결과를 그대로 다시 읽어 쓴다(낙관적 화면과 어긋나면 서버 값이 이긴다).
  const rows = (await readReactions(db, room, [id], who.id)).get(id) ?? [];
  return { message_id: id, mine: rows.find((row) => row.mine)?.emoji ?? null, reactions: rows };
}

/** 공감 칩 새로고침용: 글 번호 묶음(없으면 최근 200글)의 공감 현재 값. */
async function reactionSnapshot(
  db: D1Database, guards: D1PreparedStatement[], room: string, url: URL, me: string,
) {
  const raw = (url.searchParams.get("ids") ?? "").trim();
  const parts = raw ? raw.split(",").map((part) => part.trim()) : [];
  if (parts.length > 400 || parts.some((part) => !/^[1-9]\d{0,15}$/.test(part))) throw new Refused("invalid");
  await db.batch(guards);
  const ids = parts.length
    ? parts.map(Number)
    : (await db.prepare("SELECT DISTINCT message_id FROM message_reactions WHERE room_id=? ORDER BY message_id DESC LIMIT 200")
      .bind(room).all<{ message_id: number }>()).results.map((row) => row.message_id);
  const grouped = await readReactions(db, room, ids, me);
  return json({
    generation: await reactionGeneration(db, room),
    reactions: [...grouped].flatMap(([message_id, rows]) => rows.map((row) => ({ message_id, ...row }))),
  });
}

async function mySpace(env: Env, space: Space, action: string, method: string, body: Body) {
  const db = env.DB;
  const { id, guard } = space;
  if (action === "me" && method === "GET") {
    const [, info, usage] = await db.batch<Record<string, unknown>>([
      guard,
      db.prepare("SELECT id AS space_id,plan,status,created_at,last_seen_at,room_limit,participant_limit,retention_days," +
        "daily_post_limit,retention_rev AS retention_revision,assistant_defaults FROM spaces WHERE id=?").bind(id),
      db
        .prepare("SELECT (SELECT COUNT(*) FROM rooms WHERE owner_id=?) AS rooms," + dayCount + " AS messages_today," +
          estimatedWrites + " AS service_write_estimate," + imageUsageSql + "," + attachmentUsageSql)
        .bind(id, "space_posts", id, dayStart(), ...estimateBindings(dayStart()), ...imageUsageArgs(id),
          ...attachmentUsageArgs(id)),
      db.prepare("UPDATE spaces SET last_seen_at=unixepoch() WHERE id=? AND last_seen_at<unixepoch()-60").bind(id),
    ]);
    const { assistant_defaults, ...row } = info.results[0];
    const { service_write_estimate, ...spaceUsage } = usage.results[0];
    const estimate = Number(service_write_estimate);
    return json({ ...row, assistant_defaults: JSON.parse(assistant_defaults as string), limits: {
      ...SPACE_LIMITS, ...imageUsageLimits(env), ...attachmentUsageLimits(env), rooms: row.room_limit, participants: row.participant_limit, retention_days: row.retention_days,
      messages_per_day: row.daily_post_limit, max_messages_per_day: MAX_DAILY_POST_LIMIT,
      max_rooms: MAX_ROOMS, max_participants: MAX_ROOM_PARTICIPANTS,
      space_daily_write_limit: space.allocation, space_requests_per_day: LIMITS.space_day[0],
    }, image_uploads: imageUploadsOn(env.IMAGE_UPLOADS),
      attachment_uploads: attachmentUploadsOn(env.ATTACHMENTS), usage: { ...spaceUsage, service_capacity: {
      stage: capStage(estimate), percent: Math.floor(estimate * 100 / SPACE_LIMITS.d1_writes_per_day),
    } } });
  }
  if (action === "me" && method === "PATCH") {
    const limit = (value: unknown, max: number) => {
      if (value === undefined) return null;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) throw new Refused("invalid");
      return value;
    };
    const rooms = limit(body.room_limit, MAX_ROOMS);
    const people = limit(body.participant_limit, MAX_ROOM_PARTICIPANTS);
    const posts = limit(body.daily_post_limit, MAX_DAILY_POST_LIMIT);
    const days = body.retention_days;
    if (days !== undefined && days !== null && days !== 7 && days !== 30 && days !== 90) throw new Refused("invalid");
    if (rooms === null && people === null && posts === null && days === undefined) throw new Refused("invalid");
    const [, updated] = await db.batch([
      guard,
      db.prepare("UPDATE spaces SET room_limit=COALESCE(?1,room_limit),participant_limit=COALESCE(?2,participant_limit)," +
        " daily_post_limit=COALESCE(?7,daily_post_limit)," +
        " retention_rev=CASE WHEN ?3=1 AND retention_days IS NOT ?4 THEN retention_rev+1 ELSE retention_rev END," +
        " retention_days=CASE WHEN ?3=1 THEN ?4 ELSE retention_days END WHERE id=?5" +
        " AND (?3=0 OR ?6=1 OR COALESCE(?4,91)>=COALESCE(retention_days,91))" +
        " RETURNING room_limit,participant_limit,daily_post_limit,retention_days,retention_rev AS retention_revision",
      ).bind(rooms, people, days === undefined ? 0 : 1, days ?? null, id, body.confirm === "보관 기간 단축" ? 1 : 0, posts),
    ]);
    if (!updated.results.length) throw new Refused("invalid");
    return json(updated.results[0]);
  }
  if (action === "me/assistant-defaults" && method === "PATCH") {
    const { ai_type, delivery } = body;
    const interval = parseIntervalMinutes(body);
    if (Object.keys(body).some((field) => !["ai_type", "delivery", "interval_minutes", "check_interval_minutes"].includes(field)) ||
        typeof ai_type !== "string" || !Object.hasOwn(ASSISTANT_DEFAULTS, ai_type) ||
        assistantDefault(ai_type).delivery === "manual" ||
        (delivery !== "header" && delivery !== "get") || interval === undefined) throw new Refused("invalid");
    const settings = { delivery, interval_minutes: interval };
    await db.batch([
      guard,
      db.prepare("UPDATE spaces SET assistant_defaults=json_set(assistant_defaults,?,json(?)) WHERE id=?")
        .bind("$." + ai_type, JSON.stringify(settings), id),
    ]);
    return json({ ai_type, ...settings });
  }
  if (action === "me/participants/revoke-all" && method === "POST") {
    const target = "is_owner=0 AND room_id IN (SELECT id FROM rooms WHERE owner_id=?)";
    const now = nowSeconds();
    const scope = spaceLimit(db, id, now, true, [spaceRevocationCost, id, id], STOP_TRAFFIC, space.allocation, "revoke");
    const results = await db.batch([
      guard, ...scope.guards, ...scope.updates,
      db
        .prepare("DELETE FROM send_tickets WHERE participant_id IN (SELECT id FROM participants WHERE " + target + ")")
        .bind(id),
      db
        .prepare("UPDATE participants SET revoked=1,key_hash=lower(hex(randomblob(32))) WHERE revoked=0 AND " + target + " RETURNING id")
        .bind(id),
    ]).catch(e => spaceRateError(db, id, now, e, "revoke"));
    return json({ revoked_count: results.at(-1)!.results.length });
  }
  if (action === "me/rotate" && method === "POST") {
    const key = newKey("ams_");
    await db.batch([guard, db.prepare("UPDATE spaces SET key_hash=? WHERE id=?").bind(await sha256hex(key), id)]);
    return json({ space_id: id, key });
  }
  if (action === "me/recovery-codes" && method === "POST") {
    const { codes, inserts } = await newRecoveryCodes(db, id, space.epoch, nowSeconds());
    await db.batch([guard, db.prepare("DELETE FROM recovery_codes WHERE space_id=?").bind(id), ...inserts]);
    return json({ recovery_codes: codes });
  }
  if (action === "me" && method === "DELETE") {
    if (body.confirm !== "삭제") throw new Refused("invalid");
    const now = nowSeconds();
    const scope = spaceLimit(db, id, now, true, [spaceRevocationCost + "+64", id, id], STOP_MUTATIONS, space.allocation);
    await db.batch([
      guard, ...scope.guards, ...scope.updates,
      db.prepare("UPDATE spaces SET status='deleted',deleted_at=unixepoch() WHERE id=?").bind(id),
      db.prepare("UPDATE participants SET revoked=1 WHERE revoked=0 AND room_id IN(SELECT id FROM rooms WHERE owner_id=?)").bind(id),
      db.prepare("DELETE FROM recovery_codes WHERE space_id=?").bind(id),
    ]).catch(e => spaceRateError(db, id, now, e));
    return json({ deleted: true });
  }
  throw new Refused("not_found");
}

async function rooms(db: D1Database, space: Space, method: string, body: Body) {
  if (method === "GET") {
    const now = nowSeconds();
    // Reserve for the roster and bounded history lookup in each room.
    const cost = "MAX(2,(SELECT COALESCE(SUM(5+CASE WHEN s.retention_days IS NOT NULL AND ?-s.retention_days*86400>=" +
      " (SELECT created_at FROM messages WHERE room_id=r.id ORDER BY id LIMIT 1)" +
      " THEN 1+(3*s.retention_days+99)/50 ELSE 0 END),0)" +
      " FROM rooms r JOIN spaces s ON s.id=r.owner_id WHERE r.owner_id=?))";
    const scope = spaceLimit(db, space.id, now, true, [cost, now, space.id], STOP_TRAFFIC, space.allocation);
    const batch = await db.batch<{ participants_json: string; unread_partial: number; preview_partial: number }>([
      space.guard, ...scope.guards, ...scope.updates,
      db.prepare(
        "WITH details AS MATERIALIZED (" +
          " SELECT r.id AS room_id,r.name,r.created_at,p.id AS owner_seat,p.last_read_id," +
          " COALESCE(?1-s.retention_days*86400,?2) AS cutoff" +
          " FROM rooms r JOIN spaces s ON r.owner_id=s.id JOIN participants p ON p.room_id=r.id AND p.is_owner=1" +
          " WHERE r.owner_id=?3" +
        "), summaries AS MATERIALIZED (" +
          " SELECT d.*, CASE WHEN d.last_read_id>=coalesce(n.id,0) AND (n.id IS NULL OR n.created_at>d.cutoff)" +
          " THEN json_object('seen',0,'last',n.id,'unread',0)" +
          " ELSE (SELECT json_object('seen',count(*),'oldest',min(u.id)," +
            " 'last',max(CASE WHEN u.created_at>d.cutoff THEN u.id END)," +
            " 'unread',coalesce(sum(u.id>d.last_read_id AND u.participant_id!=d.owner_seat AND u.created_at>d.cutoff),0))" +
          " FROM (SELECT id,participant_id,created_at FROM messages WHERE room_id=d.room_id ORDER BY id DESC LIMIT 101) u" +
          ") END AS stats FROM details d LEFT JOIN messages n ON n.id=(" +
          " SELECT id FROM messages WHERE room_id=d.room_id ORDER BY id DESC LIMIT 1)" +
        "), edges AS MATERIALIZED (SELECT d.*,CASE WHEN json_extract(d.stats,'$.seen')=101" +
          " AND (json_extract(d.stats,'$.last') IS NULL OR json_extract(d.stats,'$.unread')<100) THEN " +
          historyStart("d.room_id", "0", "d.cutoff", "?1") + " ELSE 0 END AS live_start FROM summaries d)" +
        " SELECT d.room_id,d.name,d.created_at,m.body AS last_message,m.created_at AS last_message_at," +
          " EXISTS(SELECT 1 FROM message_images WHERE message_id=m.id) AS last_message_image," +
          " EXISTS(SELECT 1 FROM attachments WHERE message_id=m.id) AS last_message_attachment," +
          "(SELECT json_group_array(json_object('participant_id',p2.id,'name',p2.name,'kind',p2.kind,'ai_type',p2.ai_type," +
          " 'is_owner',p2.is_owner,'avatar_preset',p2.avatar_preset,'avatar_rev',p2.avatar_rev," +
          " 'device_label',p2.device_label,'role_note',p2.role_note))" +
          " FROM participants p2 WHERE p2.room_id=d.room_id AND p2.revoked=0) AS participants_json," +
          " min(100,json_extract(d.stats,'$.unread')) AS unread_count," +
          " (json_extract(d.stats,'$.seen')=101 AND json_extract(d.stats,'$.unread')<100 AND (" +
          " SELECT count(*)=9 OR COALESCE(MAX(u.created_at>d.cutoff AND u.participant_id<>d.owner_seat),0)" +
          " FROM (SELECT created_at,participant_id FROM messages WHERE room_id=d.room_id AND id>MAX(d.last_read_id,d.live_start)" +
          " AND id<json_extract(d.stats,'$.oldest') ORDER BY id DESC LIMIT 9) u)) AS unread_partial," +
          " (json_extract(d.stats,'$.seen')=101 AND m.id IS NULL AND (" +
          " SELECT count(*)=9 OR COALESCE(MAX(u.created_at>d.cutoff),0)" +
          " FROM (SELECT created_at FROM messages WHERE room_id=d.room_id AND id>d.live_start" +
          " AND id<json_extract(d.stats,'$.oldest') ORDER BY id DESC LIMIT 9) u)) AS preview_partial" +
        " FROM edges d LEFT JOIN messages m ON m.id=json_extract(d.stats,'$.last')" +
        " ORDER BY COALESCE(m.created_at,d.created_at) DESC,d.room_id",
      ).bind(now, Number.MIN_SAFE_INTEGER, space.id),
    ]).catch(e => spaceRateError(db, space.id, now, e));
    return json({ rooms: batch.at(-1)!.results.map(({ participants_json, unread_partial, preview_partial, ...room }) => ({
      ...room, unread_partial: Boolean(unread_partial), preview_partial: Boolean(preview_partial), participants: JSON.parse(participants_json),
    })) });
  }
  if (method !== "POST") throw new Refused("not_found");
  const name = cleanName(body.name);
  const id = newId();
  const owner = newId();
  await db.batch([
    space.guard,
    requireSql(db, "quota", "(SELECT count(*) FROM rooms WHERE owner_id=?1)<(SELECT room_limit FROM spaces WHERE id=?1)", space.id),
    db.prepare("INSERT INTO rooms(id,owner_id,name,created_at) VALUES(?,?,?,unixepoch())").bind(id, space.id, name),
    db
      .prepare(
        "INSERT INTO participants(id,room_id,name,kind,is_owner,key_hash,key_epoch,created_at) VALUES(?,?,'공간 주인','human',1,?,?,unixepoch())",
      )
      .bind(owner, id, await sha256hex(newKey("internal_")), space.epoch),
  ]);
  return json({ room_id: id, name, owner_participant_id: owner });
}

const MAX_INTERVAL_MINUTES = SPACE_LIMITS.retention_days * 1440;
const ASSISTANT_AI_TYPES = Object.keys(ASSISTANT_DEFAULTS);

function parseIntervalMinutes(body: Body): number | undefined {
  const primary = body.interval_minutes;
  const legacy = body.check_interval_minutes;
  if (primary !== undefined && legacy !== undefined && primary !== legacy) throw new Refused("invalid");
  const raw = primary !== undefined ? primary : legacy;
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > MAX_INTERVAL_MINUTES) {
    throw new Refused("invalid");
  }
  return raw;
}

function profileText(value: unknown, limit: number, singleLine = false): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || (typeof value === "string" && !value.trim())) return null;
  const text = cleanText(value);
  if ([...text].length > limit || (singleLine && text.includes("\n"))) throw new Refused("invalid");
  return text;
}

async function members(
  env: Env,
  url: URL,
  space: Space,
  room: string,
  guards: D1PreparedStatement[],
  tail: string[],
  method: string,
  body: Body,
) {
  const db = env.DB;
  if (!tail.length && method === "GET") {
    const rows = (
      await db.batch<Record<string, unknown>>([
        ...guards,
        db
          .prepare(
            "SELECT id AS participant_id,name,kind,ai_type,delivery,COALESCE(interval_minutes,10) AS interval_minutes," +
              "is_owner,revoked,issued_at_message_id,first_read_at,last_read_at,last_read_at AS last_seen_at,created_at,avatar_preset,avatar_rev,device_label,role_note," +
              " CASE WHEN first_read_at IS NULL THEN 'created' WHEN last_read_at>=unixepoch()-300 THEN 'connected' ELSE 'last_seen' END AS status" +
              " FROM participants WHERE room_id=? ORDER BY is_owner DESC,created_at,rowid",
          )
          .bind(room),
      ])
    ).at(-1)!;
    return json({ participants: rows.results.map((r) => ({ ...r, is_owner: !!r.is_owner, revoked: !!r.revoked })) });
  }
  if (method === "PATCH" && tail.length === 1) {
    if (body.kind !== undefined || body.delivery !== undefined) throw new Refused("invalid");
    const interval = parseIntervalMinutes(body);
    const ai = body.ai_type;
    if (ai !== undefined && (typeof ai !== "string" || !ASSISTANT_AI_TYPES.includes(ai))) {
      throw new Refused("invalid");
    }
    const avatar = avatarFields(body, newId());
    const changes: ReadonlyArray<readonly [string, string | number | null | undefined]> = [
      ["name", body.name === undefined ? undefined : cleanName(body.name)],
      ["ai_type", ai as string | undefined],
      ["interval_minutes", interval],
      ["device_label", profileText(body.device_label, 64, true)],
      ["role_note", profileText(body.role_note, 240)],
      ...avatar,
    ];
    const fields = changes.filter((row): row is readonly [string, string | number | null] => row[1] !== undefined);
    if (!fields.length) throw new Refused("invalid");
    const assistantEdit = ai !== undefined || interval !== undefined;
    const [, , update] = await db.batch<{ interval_minutes: number | null }>([
      ...guards,
      db.prepare(
        "UPDATE participants SET " + fields.map(([name]) => name + "=?").join(",") +
          " WHERE id=? AND room_id=?" + (assistantEdit ? " AND kind='assistant' AND is_owner=0" : "") +
          (avatar.length ? " AND revoked=0" : "") +
          " RETURNING id AS participant_id,name,ai_type,delivery,interval_minutes,device_label,role_note,avatar_preset,avatar_rev",
      ).bind(...fields.map(([, value]) => value), tail[0], room),
    ]);
    const row = update.results[0];
    if (!row) {
      const existing = await db.prepare("SELECT kind FROM participants WHERE id=? AND room_id=?")
        .bind(tail[0], room).first<{ kind: string }>();
      if (existing && assistantEdit && existing.kind !== "assistant") throw new Refused("invalid");
      throw new Refused("not_found");
    }
    return json({ ...row, interval_minutes: row.interval_minutes ?? DEFAULT_INTERVAL_MINUTES });
  }
  if (method !== "POST" || (tail.length && !(tail.length === 2 && ["reissue", "revoke"].includes(tail[1]))))
    throw new Refused("not_found");
  const key = newKey("amk_");
  const hash = await sha256hex(key);
  const pid = tail[0] ?? newId();
  if (tail.length) {
    guards.push(
      requireSql(
        db,
        "not_found",
        "EXISTS(SELECT 1 FROM participants WHERE id=? AND room_id=? AND is_owner=0)",
        pid,
        room,
      ),
    );
    guards.push(db.prepare("DELETE FROM send_tickets WHERE participant_id=?").bind(pid));
    if (tail[1] === "revoke") {
      await db.batch([
        ...guards,
        db.prepare("UPDATE participants SET key_hash=?,revoked=1 WHERE id=?").bind(hash, pid),
      ]);
      return json({ revoked: true });
    }
    const delivery = body.delivery ?? null;
    if (delivery !== null && delivery !== "header" && delivery !== "get") throw new Refused("invalid");
    const reissueInterval = parseIntervalMinutes(body);
    if (reissueInterval !== undefined) {
      const target = await db
        .prepare(
          "SELECT p.kind FROM participants p JOIN rooms r ON r.id=p.room_id WHERE p.id=? AND p.room_id=? AND r.owner_id=? AND p.is_owner=0",
        )
        .bind(pid, room, space.id)
        .first<{ kind: string }>();
      if (target && target.kind !== "assistant") throw new Refused("invalid");
    }
    guards.push(db.prepare(
      "UPDATE participants SET key_hash=?,key_epoch=?,revoked=0," +
        "delivery=CASE WHEN kind='human' THEN 'header' ELSE COALESCE(?,delivery) END," +
        "interval_minutes=CASE WHEN kind='assistant' THEN COALESCE(?,interval_minutes) ELSE interval_minutes END" +
        " WHERE id=?",
    ).bind(hash, space.epoch, delivery, reissueInterval ?? null, pid));
  } else {
    const name = cleanName(body.name);
    if (body.kind !== "human" && body.kind !== "assistant") throw new Refused("invalid");
    const ai = body.ai_type ?? (body.kind === "human" ? "human" : "other");
    const delivery = body.delivery;
    const validAi = typeof ai === "string" &&
      (body.kind === "human" ? ai === "human" : ASSISTANT_AI_TYPES.includes(ai));
    if (!validAi || (delivery !== undefined && delivery !== null && delivery !== "header" && delivery !== "get")) throw new Refused("invalid");
    const rawInterval = parseIntervalMinutes(body);
    const isAssistant = body.kind === "assistant";
    if (!isAssistant && rawInterval !== undefined) throw new Refused("invalid");
    const defaults = assistantDefault(ai);
    const savedPath = isAssistant && defaults.delivery !== "manual" ? "$." + ai : null;
    guards.push(
      requireSql(db, "quota",
        "(SELECT count(*) FROM participants WHERE room_id=?)<(SELECT participant_limit FROM spaces WHERE id=?)", room, space.id),
      db.prepare(
        "INSERT INTO participants(id,room_id,name,kind,key_hash,key_epoch,ai_type,delivery,interval_minutes,device_label,role_note,created_at)" +
        " SELECT ?1,?2,?3,?4,?5,?6,?7,COALESCE(?8,json_extract(assistant_defaults,?9),?10)," +
        " COALESCE(?11,json_extract(assistant_defaults,?12),?13),?14,?15,unixepoch() FROM spaces WHERE id=?16",
      ).bind(pid, room, name, body.kind, hash, space.epoch, ai, delivery ?? null,
        savedPath && savedPath + ".delivery", defaults.delivery === "manual" ? "header" : defaults.delivery,
        rawInterval ?? null, savedPath && savedPath + ".interval_minutes", isAssistant ? defaults.interval_minutes : null,
        profileText(body.device_label, 64, true) ?? null, profileText(body.role_note, 240) ?? null, space.id),
    );
  }
  const rows = (
    await db.batch([
      ...guards,
      db
        .prepare(
          "SELECT p.name,p.kind,p.ai_type,p.delivery,p.interval_minutes,r.name AS room_name FROM participants p JOIN rooms r ON r.id=p.room_id WHERE p.id=?",
        )
        .bind(pid),
    ])
  ).at(-1)!;
  const p = rows.results[0] as {
    name: string;
    kind: string;
    ai_type: string;
    delivery: string;
    interval_minutes: number | null;
    room_name: string;
  };
  const effectiveInterval = p.kind === "assistant" ? (p.interval_minutes ?? DEFAULT_INTERVAL_MINUTES) : DEFAULT_INTERVAL_MINUTES;
  const base = env.PUBLIC_BASE_URL || url.origin;
  const output = issued(
    base,
    room,
    p.room_name,
    pid,
    p.name,
    p.kind,
    key,
    p.ai_type,
    p.delivery,
    p.kind === "assistant" ? effectiveInterval : undefined,
  );
  return json({
    ...output,
    ai_type: p.ai_type,
    delivery: p.delivery,
    interval_minutes: effectiveInterval,
    connection_text: p.kind === "human" ? output.human_link : output.assistant_text,
  });
}

export async function api(request: Request, env: Env, url: URL) {
  if (isPreviewBot(request.headers)) throw new Refused("forbidden");
  const memberKey = request.headers.has("x-mailbox-key");
  const bearer = request.headers.has("authorization");
  if (url.searchParams.has("k") || (memberKey && bearer)) throw new Refused("invalid");
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) throw new Refused("forbidden");
  const { method } = request;
  const action = url.pathname.slice(5);
  const [root, room, part, ...tail] = action.split("/");
  const imageUpload = root === "rooms" && !!room && part === "image" && !tail.length && method === "POST";
  const imageDownload = root === "rooms" && !!room && part === "image" && tail.length === 1 && method === "GET";
  const fileUpload = root === "rooms" && !!room && part === "attachments" && !tail.length && method === "POST";
  const fileDownload = root === "rooms" && !!room && part === "attachments" && tail.length === 1 && method === "GET";
  const fileDelete = root === "rooms" && !!room && part === "attachments" && tail.length === 1 && method === "DELETE";
  const messageDelete = root === "rooms" && !!room && part === "messages" && tail.length === 1 && method === "DELETE";
  const messageReact = root === "rooms" && !!room && part === "messages" && tail.length === 2 && tail[1] === "react" &&
    method === "POST";
  const reactionSnapshotRoute = root === "rooms" && !!room && part === "reactions" && !tail.length && method === "GET";
  const body = imageUpload || fileUpload || ["GET", "HEAD"].includes(method) ? {} : await readBody(request);
  if ("k" in body || "key" in body) throw new Refused("invalid");
  if (["spaces", "spaces/recover"].includes(action) && method === "POST") {
    if (memberKey || bearer) throw new Refused("invalid");
    return enroll(request, env, url, body, action.endsWith("/recover"));
  }
  const revoke =
    method === "POST" &&
    (action === "me/participants/revoke-all" ||
      (root === "rooms" && !!room && part === "participants" && tail.length === 2 && tail[1] === "revoke"));
  const messageRoute = root === "rooms" && Boolean(room) && part === "messages" && !tail.length && ["POST", "GET"].includes(method);
  const bulkWrite = method === "POST" && action === "me/participants/revoke-all" ||
    method === "DELETE" && (action === "me" || root === "rooms" && Boolean(room) && part === undefined) || messageDelete;
  const roomList = action === "rooms" && method === "GET";
  const exportRoute = root === "rooms" && room && part === "export" && method === "GET" && !tail.length;
  const rosterRoute = root === "rooms" && room && part === "participants" && method === "GET" && !tail.length;
  const readCost = exportRoute ? EXPORT_READ_COST : rosterRoute || imageDownload || fileDownload || reactionSnapshotRoute ? 3 : 2;
  const space = bearer ? await spaceCredential(request, env, revoke, messageRoute || imageUpload || fileUpload || bulkWrite || roomList || messageReact, readCost) : undefined;
  if (fileUpload) return uploadAttachment(request, env, url, await messageActor(request, env, room, space), space?.guard);
  if (fileDownload) {
    const who = await messageActor(request, env, room, space);
    const db = env.DB;
    if (!space) await takeParticipantRead(db, who.id, nowSeconds(), who.space_id,
      spaceDailyWriteLimit(env.SPACE_DAILY_WRITE_LIMIT), readCost);
    return downloadAttachment(env, room, attachmentId(tail[0]), who, Boolean(space),
      space?.guard ?? participantRoomGuard(db, who));
  }
  if (fileDelete) return deleteAttachment(request, env, room, tail[0], space);
  if (imageUpload) {
    const relay = request.headers.get("x-mailbox-relayed-for");
    return uploadImage(request, env, url, await messageActor(request, env, room, space), relay);
  }
  if (imageDownload) {
    const who = await messageActor(request, env, room, space);
    const db = env.DB;
    if (!space) await takeParticipantRead(db, who.id, nowSeconds(), who.space_id,
      spaceDailyWriteLimit(env.SPACE_DAILY_WRITE_LIMIT), readCost);
    const guards = [
      space?.guard ?? guestRoomGuard(db, who),
      retentionGuard(db, who.space_id!, who.retention_days, who.retention_rev),
    ];
    return loadImage(db, guards, room, imageMessageId(tail[0]), retentionCutoff(who.retention_days, nowSeconds()));
  }
  if (messageRoute)
    return messages(request, env, url, room, body, space);
  if (messageReact) {
    const who = await messageActor(request, env, room, space);
    return json(await setReaction(env, who, room, tail[0], body.emoji, space));
  }
  if (messageDelete) return deleteMessage(request, env, room, tail[0], space);
  if (!space && memberKey && root === "rooms" && room && ["export", "avatars", "participants", "reactions"].includes(part) &&
      method === "GET" && !tail.length) {
    const who = await authenticate(env, request, room, request.headers.get("x-mailbox-key"), "read", false, readCost);
    if (!who.space_id || who.kind !== "human") throw new Refused("forbidden");
    const db = env.DB;
    const guards = [guestRoomGuard(db, who)];
    if (part === "export") return json(await roomExport(db, guards, room, url, who.space_id, who.retention_days, who.retention_rev));
    if (part === "avatars") return json(await readAvatars(db, guards, room, url));
    if (part === "reactions") return reactionSnapshot(db, guards, room, url, who.id);
    const [, roster] = await db.batch([...guards, db.prepare(
      "SELECT id AS participant_id,name,kind,ai_type,is_owner,avatar_preset,avatar_rev,device_label,role_note FROM participants" +
        " WHERE room_id=? AND revoked=0 ORDER BY is_owner DESC,created_at,rowid",
    ).bind(room)]);
    return json({ participants: roster.results });
  }
  if (!space) throw new Refused(memberKey ? "forbidden" : "unauthorized");
  if (root === "me") return mySpace(env, space, action, method, body);
  if (action === "rooms") return rooms(env.DB, space, method, body);
  if (root !== "rooms" || !room) throw new Refused("not_found");
  const db = env.DB;
  const guards = [
    space.guard,
    requireSql(db, "not_found", "EXISTS(SELECT 1 FROM rooms WHERE id=? AND owner_id=?)", room, space.id),
  ];
  if (part === "export" && method === "GET" && !tail.length) {
    return json(await roomExport(db, guards, room, url, space.id, space.retentionDays, space.retentionRev));
  }
  if (part === "avatars" && method === "GET" && !tail.length) return json(await readAvatars(db, guards, room, url));
  if (part === "reactions" && method === "GET" && !tail.length)
    return reactionSnapshot(db, guards, room, url, (await messageActor(request, env, room, space)).id);
  if (part === "image" && method === "DELETE" && tail.length === 1) {
    const id = imageMessageId(tail[0]);
    const results = await db.batch([...guards, db.prepare(
      "DELETE FROM message_images WHERE message_id=? AND room_id=? RETURNING message_id",
    ).bind(id, room)]);
    if (!results.at(-1)?.results.length) throw new Refused("not_found");
    return json({ deleted: true });
  }
  if (part === "participants") return members(env, url, space, room, guards, tail, method, body);
  if (part !== undefined) throw new Refused("not_found");
  if (method === "PATCH") {
    const name = cleanName(body.name);
    await db.batch([...guards, db.prepare("UPDATE rooms SET name=? WHERE id=?").bind(name, room)]);
    return json({ room_id: room, name });
  }
  if (method === "DELETE") {
    const now = nowSeconds();
    spaceReadHeadroom(space.usage, now, true, space.allocation, 24);
    const remove = (cost: WriteCost, changes: D1PreparedStatement[]) => {
      const scope = spaceLimit(db, space.id, now, true, cost, STOP_MUTATIONS, space.allocation);
      return db.batch([...guards, ...scope.guards, ...scope.updates, ...changes])
        .catch(e => spaceRateError(db, space.id, now, e));
    };
    try {
      await remove([roomDeletionCost, room, room, room], [db.prepare("DELETE FROM rooms WHERE id=?").bind(room)]);
      return json({ deleted: true });
    } catch (error) {
      const reason = refusal(error);
      if (!(reason instanceof DailyCapacity)) throw reason ?? error;
    }
    // Detach the room and invalidate its live credentials in the same transaction.
    // A Worker rollback also hides the detached room and cannot use its revoked keys.
    const participantIds = "SELECT id FROM participants WHERE room_id=?";
    await remove(["32+16*(SELECT count(*) FROM participants WHERE room_id=? AND revoked=0)" +
      "+8*(SELECT count(*) FROM participants p CROSS JOIN send_tickets t ON t.participant_id=p.id WHERE p.room_id=?)",
      room, room], [
      db.prepare("UPDATE participants SET revoked=1 WHERE room_id=? AND revoked=0").bind(room),
      db.prepare("DELETE FROM send_tickets WHERE participant_id IN (" + participantIds + ")").bind(room),
      db.prepare("UPDATE rooms SET owner_id=? WHERE id=?").bind(CLOSED_ROOM_OWNER, room),
    ]);
    return json({ deleted: true, cleanup_pending: true });
  }
  throw new Refused("not_found");
}

// 첨부 파일: 올리기(공간/참가자 열쇠), 글에 연결, 같은 방 참가자만 받기.
// D1은 한 행·BLOB이 1MB를 넘지 않아야 하므로 본문을 400KB 조각으로 나눠 담고,
// 파일 전체 상한(2,000,000바이트)은 조각 수와 합계 길이로 다시 검증한다.
import { dayStart } from "./budget";
import { Refused } from "./policy";

export const MAX_ATTACHMENT_BYTES = 2_000_000;
export const ATTACHMENT_CHUNK_BYTES = 400_000;
export const MAX_ATTACHMENTS_PER_MESSAGE = 3;
/** 글에 붙이지 않고 남은 업로드는 이 시간이 지나면 정리 대상이 된다. */
export const ATTACHMENT_PENDING_SECONDS = 3600;
export const ATTACHMENT_WRITE_RESERVE = 40;

export const ATTACHMENT_SPACE_BYTES = 20_000_000;
export const ATTACHMENT_SITE_BYTES = 300_000_000;
export const ATTACHMENT_SPACE_DAILY = 40;
export const ATTACHMENT_SITE_DAILY = 400;
const ATTACHMENT_PARTICIPANT_MINUTE = 6;

/** 붙여넣기·선택 UI가 기본으로 허용하는 형식. 그 밖의 바이너리도 octet-stream으로 받는다. */
export const ATTACHMENT_ACCEPT = [
  "image/png", "image/jpeg", "image/webp", "image/gif",
  "application/pdf", "text/plain", "text/markdown", "text/csv",
  "application/json", "application/zip",
  "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint", "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/hwp", "application/x-hwp", "application/haansofthwp", "application/vnd.hancom.hwpx",
].join(",");

const INLINE_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const EXTENSION_MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif",
  pdf: "application/pdf", txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json",
  zip: "application/zip", doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  hwp: "application/x-hwp", hwpx: "application/vnd.hancom.hwpx",
};
const MIME_SUFFIX: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
  "application/pdf": "pdf", "text/plain": "txt", "text/markdown": "md", "text/csv": "csv",
  "application/json": "json", "application/zip": "zip", "application/octet-stream": "bin",
};

const scopes = {
  site_storage: "우편함의 파일 저장 한도에 도달했습니다.",
  space_storage: "이 공간의 파일 저장 한도에 도달했습니다.",
  site_daily: "오늘 우편함의 파일 올리기 한도에 도달했습니다. UTC 자정(한국 시각 오전 9시) 이후 다시 시도해 주세요.",
  space_daily: "오늘 이 공간의 파일 올리기 한도에 도달했습니다. UTC 자정(한국 시각 오전 9시) 이후 다시 시도해 주세요.",
  participant_minute: "파일을 너무 자주 올렸습니다. 잠시 뒤 다시 시도해 주세요.",
} as const;
type Scope = keyof typeof scopes;

export class AttachmentLimit extends Refused {
  constructor(readonly scope: Scope, now = Math.floor(Date.now() / 1000)) {
    const minute = scope === "participant_minute";
    super(minute ? "rate_limited" : "quota", minute ? 60 - now % 60 : scope.endsWith("_daily") ? 86400 - now % 86400 : undefined);
  }
  get messageForUser() { return scopes[this.scope]; }
}

export function attachmentLimit(error: unknown): AttachmentLimit | undefined {
  const scope = /CHECK constraint failed: attachment_(\w+)/.exec(String(error))?.[1];
  if (scope && Object.hasOwn(scopes, scope)) return new AttachmentLimit(scope as Scope);
}

export interface AttachmentSettings {
  ATTACHMENT_MAX_BYTES?: string;
  ATTACHMENTS?: string;
}

function limit(setting: string | undefined, fallback: number, maximum: number) {
  if (!setting?.trim() || !/^\d+$/.test(setting.trim())) return fallback;
  return Math.max(1, Math.min(Number(setting), maximum));
}

export function attachmentUploadsOn(value: string | undefined) {
  return value === "on";
}

export function attachmentUsageLimits(env: AttachmentSettings) {
  return {
    attachment_max_bytes: limit(env.ATTACHMENT_MAX_BYTES, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_BYTES),
    attachment_max_files: MAX_ATTACHMENTS_PER_MESSAGE,
    attachment_storage_bytes: ATTACHMENT_SPACE_BYTES,
    site_attachment_storage_bytes: ATTACHMENT_SITE_BYTES,
    attachments_per_day: ATTACHMENT_SPACE_DAILY,
    site_attachments_per_day: ATTACHMENT_SITE_DAILY,
  };
}

/** 요청 본문을 상한까지만 읽는다. 넘으면 attachment_too_large. */
export async function readAttachmentInput(request: Request, maximum: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length"));
  if (declared > maximum) throw new Refused("attachment_too_large");
  const reader = request.body?.getReader();
  if (!reader) throw new Refused("attachment_invalid");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maximum) {
        void reader.cancel().catch(() => {});
        throw new Refused("attachment_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!total) throw new Refused("attachment_invalid");
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  return all;
}

export function decodeAttachmentBase64(value: unknown, maximum = MAX_ATTACHMENT_BYTES): Uint8Array {
  if (typeof value !== "string" || !value.length) throw new Refused("attachment_invalid");
  if (value.length > Math.ceil(maximum / 3) * 4) throw new Refused("attachment_too_large");
  if (value.length % 4 !== 0 || /[^a-z0-9+/=]/i.test(value)) throw new Refused("attachment_invalid");
  try { return Uint8Array.fromBase64(value, { lastChunkHandling: "strict" }); }
  catch { throw new Refused("attachment_invalid"); }
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]|\p{Cs}/gu;

/** 경로 구분자·제어 문자를 지우고, 확장자를 남긴 채 120자로 줄인다. */
export function cleanFilename(raw: unknown, mime: string): string {
  const source = typeof raw === "string" ? raw : "";
  let name = "";
  try { name = decodeURIComponent(source); } catch { name = source; }
  name = name.replace(/[\\/]+/g, " ").replace(CONTROL, " ").normalize("NFC").replace(/\s+/g, " ").trim();
  if (!name || name === "." || name === "..") name = "file";
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : "";
  if (!ext && MIME_SUFFIX[mime]) name += "." + MIME_SUFFIX[mime];
  const suffix = ext || (MIME_SUFFIX[mime] ? "." + MIME_SUFFIX[mime] : "");
  if ([...name].length > 120) {
    const keep = Math.max(1, 120 - [...suffix].length);
    name = [...name].slice(0, keep).join("") + suffix;
  }
  return name;
}

/** 보낸 사람이 붙인 Content-Type을 정규화하고, 없으면 확장자로 추정한다. */
export function cleanMime(raw: unknown, filename: string): string {
  const declared = typeof raw === "string" ? raw.split(";")[0].trim().toLowerCase() : "";
  if (/^[a-z0-9][a-z0-9!#$&^_.+-]{0,60}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,60}$/.test(declared)) return declared;
  return guessMime(filename);
}

function guessMime(filename: string): string {
  const match = /\.([A-Za-z0-9]{1,12})$/.exec(filename);
  return (match && EXTENSION_MIME[match[1].toLowerCase()]) || "application/octet-stream";
}

/** 이미지로 표시해도 되는지: 선언한 형식과 실제 앞부분이 모두 맞아야 한다. */
export function inlineImage(mime: string, data: Uint8Array): boolean {
  if (!INLINE_MIME.has(mime)) return false;
  if (data.length < 12) return false;
  if (mime === "image/png") return data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47;
  if (mime === "image/jpeg") return data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (mime === "image/gif") return data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38;
  return data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 && data[8] === 0x57 && data[9] === 0x45;
}

export async function attachmentDigest(data: Uint8Array) {
  const hash = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 조각 수를 먼저 정하고, 각 조각이 400KB를 넘지 않는지 확인한다. */
export function chunkIndexes(length: number): number[] {
  if (length > MAX_ATTACHMENT_BYTES) throw new Refused("attachment_too_large");
  return Array.from({ length: Math.ceil(length / ATTACHMENT_CHUNK_BYTES) }, (_, index) => index);
}

export function saveAttachment(
  db: D1Database, id: string, room: string, spaceId: string, who: string, filename: string, mime: string,
  data: Uint8Array, sha: string, now: number,
) {
  const statements = [
    db.prepare(
      "INSERT INTO attachments(id,space_id,room_id,message_id,filename,mime,bytes,sha256,created_by,created_at)" +
        " VALUES(?,?,?,NULL,?,?,?,?,?,?)",
    ).bind(id, spaceId, room, filename, mime, data.length, sha, who, now),
  ];
  const indexes = chunkIndexes(data.length);
  for (const index of indexes) {
    const start = index * ATTACHMENT_CHUNK_BYTES;
    statements.push(db.prepare("INSERT INTO attachment_chunks(attachment_id,chunk_index,data) VALUES(?,?,unhex(?))")
      .bind(id, index, data.subarray(start, start + ATTACHMENT_CHUNK_BYTES).toHex()));
  }
  return { statements, cost: ATTACHMENT_WRITE_RESERVE + indexes.length * 10 };
}

const storage = "(SELECT COALESCE(SUM(bytes),0) FROM attachment_storage WHERE owner_id=?)";

export function attachmentBudget(
  db: D1Database, spaceId: string, participant: string, bytes: number, now: number,
) {
  const day = now - now % 86400;
  const window = now - now % 60;
  const require = (scope: Scope, condition: string, ...values: (number | string)[]) =>
    db.prepare("INSERT INTO attachment_assertion(failure) SELECT '" + scope + "' WHERE NOT (" + condition + ")").bind(...values);
  const dayCountSql = "(SELECT COALESCE(MAX(count),0) FROM rate_hits WHERE bucket=? AND subject=? AND window_start=?)";
  const hit = (bucket: string, subject: string, start: number) => db.prepare(
    "INSERT INTO rate_hits(bucket,subject,window_start,count) VALUES(?,?,?,1)" +
      " ON CONFLICT(bucket,subject,window_start) DO UPDATE SET count=count+1",
  ).bind(bucket, subject, start);
  return {
    checks: [
      require("space_storage", storage + "+?<=?", spaceId, bytes, ATTACHMENT_SPACE_BYTES),
      require("site_storage", storage + "+?<=?", "", bytes, ATTACHMENT_SITE_BYTES),
      require("space_daily", dayCountSql + "<?", "attachment_space_day", spaceId, day, ATTACHMENT_SPACE_DAILY),
      require("site_daily", dayCountSql + "<?", "attachment_site_day", "all", day, ATTACHMENT_SITE_DAILY),
      require("participant_minute", dayCountSql + "<?", "attachment_upload", participant, window, ATTACHMENT_PARTICIPANT_MINUTE),
    ],
    hits: [
      hit("attachment_space_day", spaceId, day),
      hit("attachment_site_day", "all", day),
      hit("attachment_upload", participant, window),
    ],
  };
}

export const ATTACHMENT_COLUMNS =
  "a.id AS attachment_id,a.filename AS attachment_filename,a.mime AS attachment_mime,a.bytes AS attachment_bytes";

const usageDay = "(SELECT COALESCE(MAX(count),0) FROM rate_hits WHERE bucket=? AND subject=? AND window_start=?)";
export const attachmentUsageSql =
  "COALESCE((SELECT bytes FROM attachment_storage WHERE owner_id=?),0) AS attachment_storage_bytes," +
  usageDay + " AS attachments_today";
export const attachmentUsageArgs = (space: string) =>
  [space, "attachment_space_day", space, dayStart()] as const;

/** 글 한 건에 붙은 첨부(최대 3개)를 JSON 한 칸으로 모아 읽는다. 본문 바이트는 넣지 않는다. */
export const ATTACHMENT_SUMMARY_SQL =
  "COALESCE((SELECT json_group_array(json_object('id',x.id,'filename',x.filename,'mime',x.mime,'bytes',x.bytes," +
    "'inline',x.inline)) FROM (SELECT id,filename,mime,bytes," +
    "CASE WHEN mime IN ('image/png','image/jpeg','image/webp','image/gif') THEN 1 ELSE 0 END AS inline" +
    " FROM attachments WHERE message_id=m.id ORDER BY created_at,id LIMIT 3) x),'[]') AS attachments_json";

export type AttachmentSummary = {
  id: string;
  filename: string;
  mime: string;
  bytes: number;
  inline: boolean;
};

type AttachmentColumns = { attachments_json?: string | null };

export function attachAttachmentSummary<T extends AttachmentColumns>(row: T) {
  const { attachments_json, ...fields } = row;
  let attachments: AttachmentSummary[] = [];
  try { attachments = attachments_json ? JSON.parse(attachments_json) as AttachmentSummary[] : []; }
  catch { attachments = []; }
  if (!Array.isArray(attachments) || !attachments.length) return fields;
  return {
    ...fields,
    attachments: attachments.map((item) => ({ ...item, inline: item.inline === true || item.inline === (1 as unknown as boolean) })),
  };
}

/** AI·다운로드 화면이 쓰는 주소. 열쇠는 응답에 넣지 않고 호출자가 헤더나 k로 붙인다. */
export function attachmentView(room: string, attachment: AttachmentSummary) {
  return {
    ...attachment,
    download_url: `/api/rooms/${encodeURIComponent(room)}/attachments/${encodeURIComponent(attachment.id)}`,
    get_url: `/r/${encodeURIComponent(room)}/attachment/${encodeURIComponent(attachment.id)}`,
  };
}

function disposition(type: "inline" | "attachment", filename: string) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export async function loadAttachment(
  db: D1Database, guards: D1PreparedStatement[], room: string, id: string, viewer: { id: string; owner: boolean },
  cutoff: number, now: number,
) {
  const results = await db.batch([
    ...guards,
    db.prepare(
      "SELECT a.id,a.filename,a.mime,a.bytes,a.message_id,a.created_by,a.created_at AS uploaded_at," +
        " COALESCE(m.created_at,a.created_at) AS live_at" +
        " FROM attachments a LEFT JOIN messages m ON m.id=a.message_id WHERE a.id=? AND a.room_id=?",
    ).bind(id, room),
    // D1은 한 행의 값이 1MB를 넘지 않아야 하므로 조각마다 따로 받아 여기서 잇는다.
    db.prepare("SELECT hex(data) AS data FROM attachment_chunks WHERE attachment_id=? ORDER BY chunk_index")
      .bind(id),
  ]);
  const row = results.at(-2)?.results[0] as {
    filename: string; mime: string; bytes: number; message_id: number | null; created_by: string;
    uploaded_at: number; live_at: number;
  } | undefined;
  const chunks = (results.at(-1)?.results ?? []) as { data: string }[];
  if (!row) throw new Refused("not_found");
  if (row.message_id === null) {
    // 아직 글에 붙지 않은 업로드는 올린 사람(과 공간 주인)만, 1시간 안에만 받을 수 있다.
    if (!viewer.owner && row.created_by !== viewer.id) throw new Refused("not_found");
    if (row.uploaded_at + ATTACHMENT_PENDING_SECONDS < now) throw new Refused("not_found");
  } else if (row.live_at <= cutoff) {
    throw new Refused("not_found");
  }
  const body = Uint8Array.fromHex(chunks.map((chunk) => chunk.data).join(""));
  if (body.length !== row.bytes) throw new Refused("internal");
  const inline = inlineImage(row.mime, body);
  const headers: Record<string, string> = {
    "content-type": row.mime,
    "content-length": String(body.length),
    "content-disposition": disposition(inline ? "inline" : "attachment", row.filename),
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "referrer-policy": "no-referrer",
    "x-robots-tag": "noindex, nofollow, noarchive",
    "cross-origin-resource-policy": "same-origin",
  };
  return new Response(body, { headers });
}

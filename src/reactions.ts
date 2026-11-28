// 카카오톡식 공감(리액션). 한 참가자는 한 글에 이모지 하나만 남긴다(같은 이모지 재요청은 취소,
// 다른 이모지는 교체, 빈 값은 취소). 저장은 아래 표기의 표준형으로만 하므로 화면과 집계가 어긋나지 않는다.
import { Refused } from "./policy";

/** 말풍선 리액션 바에 놓이는 6종. 순서가 곧 화면 순서다. */
export const REACTION_EMOJIS = ["👍", "❤️", "😂", "😮", "😢", "👏"] as const;

/** 같은 마음으로 보내는 흔한 표기만 표준형으로 모은다(❤·♥ → ❤️). */
const ALIASES: Record<string, string> = { "❤": "❤️", "♥": "❤️", "♥️": "❤️" };

export type ReactionSummary = {
  emoji: string;
  count: number;
  names: string[];
  mine: boolean;
};

/** 빈 값·null은 '내 공감 지우기'(null). 목록 밖 값이나 문자열이 아니면 invalid. */
export function reactionValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Refused("invalid");
  const text = value.normalize("NFC").trim();
  if (!text) return null;
  const emoji = ALIASES[text] ?? text;
  if (!(REACTION_EMOJIS as readonly string[]).includes(emoji)) throw new Refused("invalid");
  return emoji;
}

/** 화면·안내와 같은 순서(👍 ❤️ 😂 😮 😢 👏)로 정렬한다. */
export function sortSummaries(rows: ReactionSummary[]): ReactionSummary[] {
  const order = (emoji: string) => {
    const at = (REACTION_EMOJIS as readonly string[]).indexOf(emoji);
    return at === -1 ? REACTION_EMOJIS.length : at;
  };
  return [...rows].sort((a, b) => order(a.emoji) - order(b.emoji));
}

/** 글 번호별 공감 요약. 없는 글은 Map에 들어가지 않으므로 호출부가 빈 배열로 채운다. */
export async function readReactions(
  db: D1Database, room: string, ids: number[], me: string,
): Promise<Map<number, ReactionSummary[]>> {
  const grouped = new Map<number, ReactionSummary[]>();
  if (!ids.length) return grouped;
  const { results } = await db
    .prepare(
      "SELECT r.message_id AS message_id,r.emoji AS emoji,count(*) AS count," +
        "json_group_array(p.name) AS names,max(CASE WHEN r.participant_id=?3 THEN 1 ELSE 0 END) AS mine" +
        " FROM message_reactions r JOIN participants p ON p.id=r.participant_id" +
        " WHERE r.room_id=?1 AND r.message_id IN (SELECT value FROM json_each(?2))" +
        " GROUP BY r.message_id,r.emoji",
    )
    .bind(room, JSON.stringify(ids), me)
    .all<{ message_id: number; emoji: string; count: number; names: string; mine: number }>();
  for (const row of results) {
    const rows = grouped.get(row.message_id) ?? [];
    rows.push({ emoji: row.emoji, count: Number(row.count), names: JSON.parse(row.names) as string[], mine: row.mine === 1 });
    grouped.set(row.message_id, rows);
  }
  for (const [id, rows] of grouped) grouped.set(id, sortSummaries(rows));
  return grouped;
}

/** 공감이 하나라도 바뀌면 값이 달라지는 저렴한 지문. 화면은 이 값이 달라졌을 때만 전체를 다시 받는다. */
export async function reactionGeneration(db: D1Database, room: string): Promise<string> {
  const row = await db
    .prepare("SELECT count(*) AS count,COALESCE(MAX(created_at),'') AS last FROM message_reactions WHERE room_id=?")
    .bind(room)
    .first<{ count: number; last: string }>();
  return `${row?.count ?? 0}:${row?.last ?? ""}`;
}

/** 평문 안내(비서 GET 경로)에 붙는 한 줄 요약: '#7 공감 👍2 ❤️1 (승현,이윤)' */
export function reactionLine(id: number, rows: ReactionSummary[]): string | null {
  if (!rows.length) return null;
  const head = rows.map((row) => `${row.emoji}${row.count}`).join(" ");
  const names = [...new Set(rows.flatMap((row) => row.names))].join(",");
  return `#${id} 공감 ${head} (${names})`;
}

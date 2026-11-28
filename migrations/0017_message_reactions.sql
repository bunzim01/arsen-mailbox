-- 카카오톡식 공감(리액션). 한 참가자는 한 글에 이모지 하나만 남긴다(기본 키가 그 규칙이다).
-- 같은 이모지를 다시 보내면 행이 지워지고, 다른 이모지를 보내면 교체된다.
CREATE TABLE message_reactions (
    room_id TEXT NOT NULL,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
    emoji TEXT NOT NULL CHECK(length(emoji) BETWEEN 1 AND 16),
    created_at TEXT NOT NULL,
    PRIMARY KEY (room_id, message_id, participant_id)
);
-- 방 하나의 글 묶음(메시지 목록·공감 새로고침)을 한 번에 훑기 위한 색인.
CREATE INDEX message_reactions_room ON message_reactions(room_id, message_id);
-- 만료 글 정리에서 남은 행을 찾을 때 쓴다.
CREATE INDEX message_reactions_created ON message_reactions(created_at);

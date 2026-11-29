-- 채팅 첨부 파일. D1/SQLite의 행·BLOB 크기 한도(1MB)를 넘지 않도록 본문은 400KB 조각으로 나눠 담는다.
-- 파일 하나의 상한은 2,000,000바이트(약 2MB)이며, 서버가 조각 수와 전체 크기를 모두 검사한다.
CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  -- 올린 뒤 전송 전이면 NULL, 글이 저장되면 그 글 번호.
  message_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
  filename TEXT NOT NULL CHECK(length(filename) BETWEEN 1 AND 120),
  mime TEXT NOT NULL CHECK(length(mime) BETWEEN 3 AND 120),
  bytes INTEGER NOT NULL CHECK(bytes BETWEEN 1 AND 2000000),
  sha256 TEXT NOT NULL CHECK(length(sha256)=64),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX attachments_room ON attachments(room_id, id);
CREATE INDEX attachments_message ON attachments(message_id);
CREATE INDEX attachments_space ON attachments(space_id);
-- 전송하지 않고 남은 업로드를 시간이 지나 지울 때 쓴다.
CREATE INDEX attachments_pending ON attachments(created_at) WHERE message_id IS NULL;

CREATE TABLE attachment_chunks (
  attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL CHECK(chunk_index BETWEEN 0 AND 15),
  data BLOB NOT NULL CHECK(length(data) BETWEEN 1 AND 400000),
  PRIMARY KEY (attachment_id, chunk_index)
);

-- 공간별·전체 저장량을 글과 같은 트랜잭션에서 센다.
CREATE TABLE attachment_storage (
  owner_id TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL CHECK(bytes>=0)
);
CREATE TRIGGER attachment_added AFTER INSERT ON attachments BEGIN
  INSERT OR IGNORE INTO attachment_storage(owner_id,bytes) VALUES(NEW.space_id,0),('',0);
  UPDATE attachment_storage SET bytes=bytes+NEW.bytes WHERE owner_id IN (NEW.space_id,'');
END;
CREATE TRIGGER attachment_removed AFTER DELETE ON attachments BEGIN
  UPDATE attachment_storage SET bytes=bytes-OLD.bytes WHERE owner_id IN (OLD.space_id,'');
  DELETE FROM attachment_storage WHERE owner_id IN (OLD.space_id,'') AND bytes=0;
END;

-- 이미지와 같은 방식: 한도에 걸리면 이 표의 CHECK 제약이 이름을 남기고 배치 전체가 롤백된다.
CREATE TABLE attachment_assertion (
  failure TEXT NOT NULL,
  CONSTRAINT attachment_site_storage CHECK(failure!='site_storage'),
  CONSTRAINT attachment_space_storage CHECK(failure!='space_storage'),
  CONSTRAINT attachment_site_daily CHECK(failure!='site_daily'),
  CONSTRAINT attachment_space_daily CHECK(failure!='space_daily'),
  CONSTRAINT attachment_participant_minute CHECK(failure!='participant_minute')
);

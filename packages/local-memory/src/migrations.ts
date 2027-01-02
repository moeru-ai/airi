import type { DatabaseSync } from 'node:sqlite'

const applicationId = 0x4D31424D
const migrations = [
  `
  CREATE TABLE state (
    id INTEGER PRIMARY KEY CHECK(id = 1), catalog INTEGER NOT NULL DEFAULT 0,
    policy INTEGER NOT NULL DEFAULT 0, deletion INTEGER NOT NULL DEFAULT 0,
    route_epoch INTEGER NOT NULL DEFAULT 0, global_enabled INTEGER NOT NULL DEFAULT 0 CHECK(global_enabled IN (0, 1))
  ) STRICT;
  INSERT INTO state (id) VALUES (1);
  CREATE TABLE items (
    user TEXT NOT NULL, character TEXT NOT NULL, item TEXT NOT NULL,
    classification TEXT NOT NULL CHECK(classification IN ('ordinary', 'sensitive')),
    current_revision INTEGER NOT NULL CHECK(current_revision >= 1),
    PRIMARY KEY (user, character, item),
    FOREIGN KEY (user, character, item, current_revision) REFERENCES revisions(user, character, item, revision)
      DEFERRABLE INITIALLY DEFERRED
  ) STRICT;
  CREATE TABLE events (
    user TEXT NOT NULL, character TEXT NOT NULL, event TEXT NOT NULL,
    session TEXT, turn TEXT, at INTEGER, source TEXT,
    CHECK((source IS NULL AND session IS NULL AND turn IS NULL AND at IS NULL)
       OR (source IS NOT NULL AND session IS NOT NULL AND turn IS NOT NULL AND at IS NOT NULL)),
    PRIMARY KEY (user, character, event)
  ) STRICT;
  CREATE TABLE revisions (
    id INTEGER PRIMARY KEY, user TEXT NOT NULL, character TEXT NOT NULL, item TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision >= 1), event TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('fact', 'episode', 'intention', 'relationship')),
    valid_from INTEGER NOT NULL, valid_to INTEGER,
    span_begin INTEGER, span_end INTEGER, payload TEXT,
    CHECK(valid_to IS NULL OR valid_from < valid_to),
    CHECK((payload IS NULL AND span_begin IS NULL AND span_end IS NULL)
       OR (payload IS NOT NULL AND span_begin >= 0 AND span_end > span_begin)),
    UNIQUE (user, character, item, revision),
    FOREIGN KEY (user, character, item) REFERENCES items ON DELETE CASCADE,
    FOREIGN KEY (user, character, event) REFERENCES events
  ) STRICT;
  CREATE INDEX revisions_event ON revisions(user, character, event);
  CREATE INDEX revisions_time ON revisions(user, character, valid_from, valid_to);
  CREATE TABLE operations (
    user TEXT NOT NULL, character TEXT NOT NULL, operation TEXT NOT NULL,
    fingerprint BLOB NOT NULL, item TEXT NOT NULL, revision INTEGER NOT NULL,
    PRIMARY KEY(user, character, operation),
    FOREIGN KEY(user, character, item, revision) REFERENCES revisions(user, character, item, revision) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE facts (
    revision_id INTEGER PRIMARY KEY REFERENCES revisions(id) ON DELETE CASCADE,
    subject TEXT NOT NULL, predicate TEXT NOT NULL, polarity TEXT NOT NULL CHECK(polarity IN ('positive', 'negative'))
  ) STRICT;
  CREATE TABLE episodes (
    revision_id INTEGER PRIMARY KEY REFERENCES revisions(id) ON DELETE CASCADE,
    setting TEXT, activity TEXT, participants TEXT NOT NULL, outcome TEXT
  ) STRICT;
  CREATE TABLE episode_events (
    revision_id INTEGER NOT NULL REFERENCES episodes(revision_id) ON DELETE CASCADE,
    sequence INTEGER NOT NULL, span_begin INTEGER NOT NULL, span_end INTEGER NOT NULL CHECK(span_end > span_begin),
    PRIMARY KEY(revision_id, sequence)
  ) STRICT;
  CREATE TABLE intentions (
    revision_id INTEGER PRIMARY KEY REFERENCES revisions(id) ON DELETE CASCADE,
    due INTEGER NOT NULL, expires INTEGER NOT NULL CHECK(expires > due),
    state TEXT NOT NULL CHECK(state IN ('pending', 'fulfilled', 'expired', 'cancelled'))
  ) STRICT;
  CREATE TABLE vault (
    revision_id INTEGER PRIMARY KEY REFERENCES revisions(id) ON DELETE CASCADE,
    key_version INTEGER NOT NULL CHECK(key_version = 1),
    nonce BLOB NOT NULL UNIQUE CHECK(length(nonce) = 12), tag BLOB NOT NULL CHECK(length(tag) = 16),
    ciphertext BLOB NOT NULL
  ) STRICT;
  CREATE TABLE vector_profile (
    name TEXT PRIMARY KEY, dimensions INTEGER NOT NULL CHECK(dimensions = 384)
  ) STRICT;
  CREATE TABLE projections (
    revision_id INTEGER PRIMARY KEY REFERENCES revisions(id) ON DELETE CASCADE,
    text TEXT NOT NULL
  ) STRICT;
  CREATE TABLE vectors (
    revision_id INTEGER PRIMARY KEY REFERENCES projections(revision_id) ON DELETE CASCADE,
    profile TEXT NOT NULL REFERENCES vector_profile(name),
    value BLOB NOT NULL CHECK(length(value) = 384), norm REAL NOT NULL CHECK(norm > 0)
  ) STRICT;
  CREATE VIRTUAL TABLE search USING fts5(text, content='projections', content_rowid='revision_id', tokenize='unicode61');
  CREATE TRIGGER projection_insert AFTER INSERT ON projections BEGIN
    INSERT INTO search(rowid, text) VALUES (NEW.revision_id, NEW.text);
  END;
  CREATE TRIGGER projection_delete AFTER DELETE ON projections BEGIN
    INSERT INTO search(search, rowid, text) VALUES ('delete', OLD.revision_id, OLD.text);
  END;
  CREATE TRIGGER projection_immutable BEFORE UPDATE ON projections BEGIN
    SELECT RAISE(ABORT, 'replace projection transactionally');
  END;
  `,
  `
  CREATE TABLE entities (
    revision_id INTEGER NOT NULL REFERENCES revisions(id) ON DELETE CASCADE,
    entity TEXT NOT NULL, name TEXT NOT NULL, span_begin INTEGER NOT NULL, span_end INTEGER NOT NULL CHECK(span_end > span_begin),
    PRIMARY KEY(revision_id, entity)
  ) STRICT;
  CREATE TABLE aliases (
    revision_id INTEGER NOT NULL, entity TEXT NOT NULL, alias TEXT NOT NULL,
    PRIMARY KEY(revision_id, entity, alias),
    FOREIGN KEY(revision_id, entity) REFERENCES entities ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX aliases_lookup ON aliases(alias);
  CREATE TABLE relations (
    revision_id INTEGER NOT NULL, source TEXT NOT NULL, target TEXT NOT NULL,
    predicate TEXT NOT NULL CHECK(predicate IN ('participated-in', 'located-at', 'responsible-for', 'member-of', 'mentor', 'knows', 'role', 'prefers')),
    span_begin INTEGER NOT NULL, span_end INTEGER NOT NULL CHECK(span_end > span_begin),
    PRIMARY KEY(revision_id, source, target, predicate),
    FOREIGN KEY(revision_id, source) REFERENCES entities ON DELETE CASCADE,
    FOREIGN KEY(revision_id, target) REFERENCES entities ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX relations_target ON relations(target, predicate);
  ALTER TABLE facts ADD COLUMN object TEXT;
  CREATE INDEX facts_identity ON facts(subject, predicate, polarity, object);
  `,
  `
  DROP INDEX aliases_lookup;
  CREATE INDEX aliases_lookup ON aliases(alias, revision_id);
  `,
  `
  CREATE TABLE formation_state (
    id INTEGER PRIMARY KEY CHECK(id = 1), fence INTEGER NOT NULL DEFAULT 0, authority TEXT, rejections INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  INSERT INTO formation_state(id) VALUES(1);
  CREATE TABLE formation_consent (
    user TEXT NOT NULL, character TEXT NOT NULL, epoch INTEGER NOT NULL, enabled INTEGER NOT NULL,
    PRIMARY KEY(user, character)
  ) STRICT;
  CREATE TABLE formation_sources (
    user TEXT NOT NULL, character TEXT NOT NULL, session TEXT NOT NULL, message TEXT NOT NULL,
    revision INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(user, character, session, message)
  ) STRICT;
  CREATE TABLE formation_receipts (
    operation TEXT PRIMARY KEY, fingerprint TEXT NOT NULL,
    user TEXT NOT NULL, character TEXT NOT NULL, session TEXT NOT NULL, message TEXT NOT NULL,
    source_revision INTEGER NOT NULL, source_at INTEGER NOT NULL,
    consent INTEGER NOT NULL, authorization INTEGER NOT NULL,
    status TEXT NOT NULL, reason TEXT NOT NULL, event TEXT, content TEXT, bytes INTEGER NOT NULL,
    item TEXT, revision INTEGER, supersedes_item TEXT, supersedes_revision INTEGER, attempts INTEGER NOT NULL DEFAULT 0, admitted_at INTEGER NOT NULL DEFAULT (unixepoch()),
    CHECK(status = 'queued' OR (content IS NULL AND bytes = 0))
  ) STRICT;
  CREATE INDEX formation_pending ON formation_receipts(status, source_at, operation);
  CREATE INDEX formation_source_receipts ON formation_receipts(user, character, session, message);
  CREATE INDEX formation_item_receipts ON formation_receipts(user, character, item);
  CREATE TABLE formation_slots (
    user TEXT NOT NULL, character TEXT NOT NULL, slot TEXT NOT NULL, item TEXT NOT NULL, value TEXT NOT NULL, latest_at INTEGER NOT NULL,
    PRIMARY KEY(user, character, slot),
    FOREIGN KEY(user, character, item) REFERENCES items ON DELETE CASCADE
  ) STRICT;
  `,
  `
  ALTER TABLE formation_sources ADD COLUMN sha256 TEXT;
  CREATE TABLE formation_retired_sessions (
    user TEXT NOT NULL, character TEXT NOT NULL, session TEXT NOT NULL,
    PRIMARY KEY(user, character, session)
  ) STRICT;
  CREATE TABLE formation_replacements (
    user TEXT NOT NULL, character TEXT NOT NULL, session TEXT NOT NULL, message TEXT NOT NULL,
    revision INTEGER NOT NULL, sha256 TEXT NOT NULL,
    PRIMARY KEY(user, character, session, message)
  ) STRICT;
  UPDATE formation_sources SET sha256 = (SELECT json_extract(r.event, '$.userMessage.sha256') FROM formation_receipts r WHERE r.user = formation_sources.user AND r.character = formation_sources.character AND r.session = formation_sources.session AND r.message = formation_sources.message AND r.source_revision = formation_sources.revision AND r.event IS NOT NULL LIMIT 1) WHERE deleted = 0;
  CREATE TABLE formation_admission_aliases (
    operation TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, original TEXT NOT NULL REFERENCES formation_receipts(operation)
  ) STRICT;
  CREATE TABLE formation_forgotten_slots (
    user TEXT NOT NULL, character TEXT NOT NULL, slot TEXT NOT NULL,
    PRIMARY KEY(user, character, slot)
  ) STRICT;
  CREATE TABLE formation_controls (
    operation TEXT PRIMARY KEY, fingerprint TEXT NOT NULL,
    user TEXT NOT NULL, character TEXT NOT NULL, session TEXT NOT NULL, receipt TEXT NOT NULL
  ) STRICT;
  `,
  `
  CREATE INDEX formation_pending_controls ON formation_controls(operation) WHERE json_extract(receipt, '$.status') = 'deferred';
  UPDATE formation_sources SET sha256 = NULL WHERE deleted <> 0 OR rowid IN (
    SELECT s.rowid FROM formation_receipts f JOIN formation_sources s ON s.user = f.user AND s.character = f.character
      AND s.session = f.session AND s.message = f.message AND s.revision = f.source_revision
    WHERE f.status = 'forgotten'
  );
  `,
  `
  CREATE TABLE revision_vectors (
    revision_id INTEGER PRIMARY KEY REFERENCES revisions(id) ON DELETE CASCADE,
    profile TEXT NOT NULL REFERENCES vector_profile(name),
    value BLOB NOT NULL CHECK(length(value) = 384), norm REAL NOT NULL CHECK(norm > 0)
  ) STRICT;
  INSERT INTO revision_vectors SELECT * FROM vectors;
  DROP TABLE vectors;
  ALTER TABLE revision_vectors RENAME TO vectors;
  ALTER TABLE episodes ADD COLUMN event_identity TEXT;
  CREATE INDEX episode_identity ON episodes(event_identity, revision_id) WHERE event_identity IS NOT NULL;
  `,
  `
  CREATE INDEX entities_identity ON entities(entity, revision_id);
  `,
  `
  CREATE TRIGGER vector_ordinary_insert BEFORE INSERT ON vectors
  WHEN NOT EXISTS (
    SELECT 1 FROM revisions r JOIN items i USING(user, character, item)
    WHERE r.id = NEW.revision_id AND i.classification = 'ordinary'
  ) BEGIN
    SELECT RAISE(ABORT, 'ineligible-vector-revision');
  END;
  CREATE TRIGGER vector_ordinary_update BEFORE UPDATE ON vectors
  WHEN NOT EXISTS (
    SELECT 1 FROM revisions r JOIN items i USING(user, character, item)
    WHERE r.id = NEW.revision_id AND i.classification = 'ordinary'
  ) BEGIN
    SELECT RAISE(ABORT, 'ineligible-vector-revision');
  END;
  `,
  `
  CREATE TABLE management_operations (
    operation TEXT PRIMARY KEY, user TEXT NOT NULL, character TEXT NOT NULL,
    fingerprint TEXT NOT NULL, receipt TEXT NOT NULL, pending TEXT
  ) STRICT;
  CREATE INDEX management_pending ON management_operations(user, character, operation) WHERE pending IS NOT NULL;
  CREATE TABLE management_corrections (
    user TEXT NOT NULL, character TEXT NOT NULL, item TEXT NOT NULL, revision INTEGER NOT NULL, operation TEXT NOT NULL,
    PRIMARY KEY(user, character, item, revision),
    FOREIGN KEY(user, character, item, revision) REFERENCES revisions(user, character, item, revision) ON DELETE CASCADE
  ) STRICT;
  CREATE TABLE management_recall_policy (
    user TEXT NOT NULL, character TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    PRIMARY KEY(user, character)
  ) STRICT;
  CREATE INDEX management_catalog_order ON revisions(user, character, valid_from, id);
  `,
  `
  CREATE INDEX formation_slots_item ON formation_slots(user, character, item);
  CREATE INDEX operations_revision ON operations(user, character, item, revision);
  `,
]

/** Each version moves forward in one write transaction, including the version marker. */
export function migrate(db: DatabaseSync, target = migrations.length): void {
  const storedId = Number(db.prepare('PRAGMA application_id').get()?.application_id)
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version)
  if ((storedId !== applicationId && (storedId !== 0 || version !== 0
    || db.prepare('SELECT 1 FROM sqlite_schema WHERE name NOT LIKE \'sqlite_%\' LIMIT 1').get()))
  || target < version || target > migrations.length) {
    throw new Error('incompatible-memory-database')
  }

  for (let index = version; index < target; index++) {
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(migrations[index])
      db.exec(`PRAGMA application_id = ${applicationId}; PRAGMA user_version = ${index + 1}; COMMIT`)
    }
    catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}

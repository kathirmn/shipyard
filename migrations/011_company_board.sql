-- Company engine: the job board. Stories, defects and every message between the agents of one ticket.
CREATE TABLE company_stories(
 id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(id), code TEXT NOT NULL,
 title TEXT NOT NULL, description TEXT NOT NULL, acceptance_json TEXT NOT NULL, paths_json TEXT NOT NULL, depends_on_json TEXT NOT NULL,
 priority INTEGER NOT NULL DEFAULT 50,
 status TEXT NOT NULL CHECK(status IN ('BACKLOG','IN_DEV','IN_QA','DEFECTS_OPEN','DONE','BLOCKED')),
 dev_driver TEXT NOT NULL, dev_model TEXT NOT NULL, dev_effort TEXT NOT NULL, dev_tags_json TEXT NOT NULL DEFAULT '[]', dev_rationale TEXT NOT NULL DEFAULT '', dev_session TEXT,
 qa_driver TEXT NOT NULL, qa_model TEXT NOT NULL, qa_effort TEXT NOT NULL, qa_tags_json TEXT NOT NULL DEFAULT '[]', qa_rationale TEXT NOT NULL DEFAULT '', qa_session TEXT,
 round INTEGER NOT NULL DEFAULT 0,
 spent_micros INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
 created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, UNIQUE(ticket_id, code)) STRICT;
CREATE TABLE company_defects(
 id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(id), story_id TEXT NOT NULL REFERENCES company_stories(id), code TEXT NOT NULL,
 severity TEXT NOT NULL CHECK(severity IN ('CRITICAL','HIGH','MEDIUM','LOW')),
 status TEXT NOT NULL CHECK(status IN ('OPEN','IN_FIX','READY_FOR_QA','VERIFIED_CLOSED','REJECTED_BY_LEAD')),
 title TEXT NOT NULL, repro_steps TEXT NOT NULL, repro_command TEXT NOT NULL DEFAULT '', expected TEXT NOT NULL, actual TEXT NOT NULL,
 regression_test_path TEXT, assigned_driver TEXT, assigned_model TEXT, assigned_effort TEXT, raised_by TEXT NOT NULL, fix_summary TEXT,
 round INTEGER NOT NULL DEFAULT 1, signature TEXT NOT NULL,
 created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, UNIQUE(ticket_id, code)) STRICT;
CREATE INDEX company_defects_story ON company_defects(story_id, status);
CREATE TABLE company_messages(
 id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(id), story_id TEXT, defect_id TEXT,
 sender_role TEXT NOT NULL CHECK(sender_role IN ('MAIN','BUSINESS','ARCHITECT','DEV','QA','OWNER','SYSTEM')), sender_agent TEXT NOT NULL,
 recipient_role TEXT NOT NULL CHECK(recipient_role IN ('MAIN','BUSINESS','ARCHITECT','DEV','QA','OWNER','ALL')),
 kind TEXT NOT NULL CHECK(kind IN ('BOARD_PLAN','ASSIGNMENT','QUESTION','ANSWER','HANDOFF_TO_QA','DEFECT_RAISED','DEFECT_FIXED','DEFECT_VERIFIED','ESCALATION','STORY_DONE','SIGN_OFF','OWNER_NOTE')),
 body TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}', created_ms INTEGER NOT NULL) STRICT;
CREATE INDEX company_messages_ticket ON company_messages(ticket_id, created_ms);

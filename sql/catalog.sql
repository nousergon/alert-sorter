-- The alert catalog: every alert and error event, and the faults they belong to. PostgreSQL 15 or later (MERGE).
-- Run from the folder that holds one run's events.ndjson and faults.ndjson, as the alert sorter wrote them:
--   psql -X -v ON_ERROR_STOP=1 -v run=<the run's folder name> -f catalog.sql
-- Loading a run twice changes nothing: rows are keyed, and a run already in alerts.load is skipped.
\set ON_ERROR_STOP on

BEGIN;

CREATE SCHEMA IF NOT EXISTS alerts;

-- One fault per component and condition. Kept.
CREATE TABLE IF NOT EXISTS alerts.fault (
  component    text        NOT NULL,
  condition    text        NOT NULL,
  first_seen   timestamptz NOT NULL,
  last_seen    timestamptz NOT NULL,
  event_count  bigint      NOT NULL DEFAULT 0,
  state        text        NOT NULL CHECK (state IN ('open', 'closed')),
  outcome      text        NOT NULL CHECK (outcome IN ('fix', 'fix-alert', 'person', 'incident', 'waiting')),
  sent_to      text,
  wait_until   date,
  closed_at    timestamptz,
  close_reason text,
  PRIMARY KEY (component, condition)
);

-- One message, check result, alarm change or record, never changed. Deleted after 90 days: the text holds private detail.
-- condition is null for information only, which then belongs to no fault.
CREATE TABLE IF NOT EXISTS alerts.event (
  source    text        NOT NULL,
  source_id text        NOT NULL,
  seen_at   timestamptz NOT NULL,
  component text        NOT NULL,
  condition text,
  state     text,
  severity  text        NOT NULL,
  text      text        NOT NULL,
  link      text,
  channels  jsonb,
  PRIMARY KEY (source, source_id),
  FOREIGN KEY (component, condition) REFERENCES alerts.fault (component, condition)
);
CREATE INDEX IF NOT EXISTS event_seen_at ON alerts.event (seen_at);
CREATE INDEX IF NOT EXISTS event_fault ON alerts.event (component, condition);

-- One row per run loaded: what the loader did, and how late.
CREATE TABLE IF NOT EXISTS alerts.load (
  run         text        PRIMARY KEY,
  loaded_at   timestamptz NOT NULL DEFAULT now(),
  events_read integer     NOT NULL,
  events_new  integer     NOT NULL,
  faults_read integer     NOT NULL,
  closed      integer     NOT NULL
);

SELECT EXISTS (SELECT 1 FROM alerts.load WHERE run = :'run') AS loaded \gset
\if :loaded
  \echo '{"step": "load", "outcome": "skipped", "reason": "already loaded"}'
  COMMIT;
  \quit
\endif

-- Whole lines: the CSV quote and delimiter are control characters, which JSON never leaves unescaped.
CREATE TEMP TABLE staged_fault (doc jsonb) ON COMMIT DROP;
CREATE TEMP TABLE staged_event (doc jsonb) ON COMMIT DROP;
\copy staged_fault (doc) FROM 'faults.ndjson' WITH (FORMAT csv, QUOTE E'\x01', DELIMITER E'\x02')
\copy staged_event (doc) FROM 'events.ndjson' WITH (FORMAT csv, QUOTE E'\x01', DELIMITER E'\x02')

-- A newer run decides the state; an older one only widens the times.
MERGE INTO alerts.fault f
USING (
  SELECT DISTINCT ON (r.component, r.condition) r.*
  FROM staged_fault, jsonb_populate_record(NULL::alerts.fault, doc) r
  ORDER BY r.component, r.condition, r.last_seen DESC
) s
ON f.component = s.component AND f.condition = s.condition
WHEN MATCHED AND s.last_seen >= f.last_seen THEN UPDATE SET
  first_seen = least(f.first_seen, s.first_seen), last_seen = s.last_seen, state = s.state, outcome = s.outcome,
  sent_to = s.sent_to, wait_until = s.wait_until, closed_at = s.closed_at, close_reason = s.close_reason
WHEN MATCHED THEN UPDATE SET first_seen = least(f.first_seen, s.first_seen)
WHEN NOT MATCHED THEN INSERT (component, condition, first_seen, last_seen, state, outcome, sent_to, wait_until, closed_at, close_reason)
  VALUES (s.component, s.condition, s.first_seen, s.last_seen, s.state, s.outcome, s.sent_to, s.wait_until, s.closed_at, s.close_reason);

CREATE TEMP TABLE new_event ON COMMIT DROP AS
SELECT DISTINCT ON (r.source, r.source_id) r.*
FROM staged_event, jsonb_populate_record(NULL::alerts.event, doc) r
WHERE NOT EXISTS (SELECT 1 FROM alerts.event e WHERE e.source = r.source AND e.source_id = r.source_id)
  -- One already past its retention would come back at each load.
  AND r.seen_at >= now() - interval '90 days'
ORDER BY r.source, r.source_id, r.seen_at;

MERGE INTO alerts.event e
USING new_event s
ON e.source = s.source AND e.source_id = s.source_id
WHEN NOT MATCHED THEN INSERT (source, source_id, seen_at, component, condition, state, severity, text, link, channels)
  VALUES (s.source, s.source_id, s.seen_at, s.component, s.condition, s.state, s.severity, s.text, s.link, s.channels);

UPDATE alerts.fault f SET event_count = f.event_count + n.count
FROM (SELECT component, condition, count(*) FROM new_event WHERE condition IS NOT NULL GROUP BY 1, 2) n
WHERE f.component = n.component AND f.condition = n.condition;

-- The sorter's window is its quiet time: an open fault last seen before the window, and absent from this run,
-- has been quiet that long.
WITH run AS (SELECT max((doc ->> 'window_start')::timestamptz) AS window_start FROM staged_fault),
closed AS (
  UPDATE alerts.fault f SET state = 'closed', closed_at = run.window_start, close_reason = 'quiet'
  FROM run
  WHERE f.state = 'open' AND f.last_seen < run.window_start
    AND NOT EXISTS (SELECT 1 FROM staged_fault WHERE doc ->> 'component' = f.component AND doc ->> 'condition' = f.condition)
  RETURNING 1
)
INSERT INTO alerts.load (run, events_read, events_new, faults_read, closed)
SELECT :'run', (SELECT count(*) FROM staged_event), (SELECT count(*) FROM new_event),
  (SELECT count(*) FROM staged_fault), (SELECT count(*) FROM closed);

DELETE FROM alerts.event WHERE seen_at < now() - interval '90 days';

SELECT json_build_object('step', 'load', 'outcome', 'loaded', 'run', run, 'events_read', events_read,
  'events_new', events_new, 'faults_read', faults_read, 'closed', closed) FROM alerts.load WHERE run = :'run' \g (tuples_only format=unaligned)

COMMIT;

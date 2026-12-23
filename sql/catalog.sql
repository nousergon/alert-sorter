-- The alert catalog: every alert and error event, and the fault episodes they belong to. PostgreSQL 15 or later (MERGE).
-- Run from the folder that holds one run's events.ndjson and faults.ndjson, as the alert sorter wrote them:
--   psql -X -v ON_ERROR_STOP=1 -v run=<the run's folder name> -f catalog.sql
-- Loading a run twice changes nothing: rows are keyed, and a run already in alerts.load is skipped.
\set ON_ERROR_STOP on

BEGIN;

CREATE SCHEMA IF NOT EXISTS alerts;

-- One episode of a problem. A fault that comes back after it closed opens a new row, so repeats can be counted. Kept.
CREATE TABLE IF NOT EXISTS alerts.fault (
  fault_id     bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  component    text        NOT NULL,
  condition    text        NOT NULL,
  -- The open fault this one is an effect of. For the dependency rule, which is not built: nothing writes it yet.
  cause_id     bigint      REFERENCES alerts.fault (fault_id),
  state        text        NOT NULL CHECK (state IN ('open', 'closed')),
  treatment    text        NOT NULL CHECK (treatment IN ('fix', 'fix-alert', 'person', 'incident', 'waiting')),
  -- The rule that gave the treatment, and when it was first marked noisy: for the rules not built yet. Nothing writes them.
  rule         text,
  noisy_since  timestamptz,
  -- The issue against the sender, when the alert itself is wrong. Nothing files one yet.
  alert_issue  text,
  opened_at    timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  event_count  bigint      NOT NULL DEFAULT 0,
  wait_until   date,
  -- Where its work is: the issue of a fix, the page of an incident.
  work_link    text,
  closed_at    timestamptz,
  close_reason text
);
CREATE UNIQUE INDEX IF NOT EXISTS fault_one_open ON alerts.fault (component, condition) WHERE state = 'open';
CREATE INDEX IF NOT EXISTS fault_key ON alerts.fault (component, condition, opened_at);

-- One message, check result, alarm change or record, never changed. Deleted after 90 days: the text holds private detail.
-- fault_id is empty for information. sent_to is the sender's delivery outcome per channel, such as {"telegram": true}.
CREATE TABLE IF NOT EXISTS alerts.event (
  source    text        NOT NULL,
  source_id text        NOT NULL,
  seen_at   timestamptz NOT NULL,
  component text        NOT NULL,
  condition text        NOT NULL,
  severity  text        NOT NULL,
  text      text        NOT NULL,
  run_id    text,
  link      text,
  sent_to   jsonb,
  fault_id  bigint      REFERENCES alerts.fault (fault_id),
  PRIMARY KEY (source, source_id)
);
CREATE INDEX IF NOT EXISTS event_seen_at ON alerts.event (seen_at);
CREATE INDEX IF NOT EXISTS event_fault ON alerts.event (fault_id);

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

CREATE TEMP TABLE seen ON COMMIT DROP AS
SELECT DISTINCT ON (r.component, r.condition) r.component, r.condition, r.opened_at, r.last_seen_at, r.state,
  r.treatment, r.work_link, r.wait_until, r.closed_at, r.close_reason
FROM staged_fault, jsonb_populate_record(NULL::alerts.fault, doc) r
ORDER BY r.component, r.condition, r.last_seen_at DESC;

-- The sorter's window is its quiet time. An open episode last seen before the window has been quiet that long, unless
-- this run still sees the fault from before the window (a check whose bad result is old). It closes first, so a record
-- in the window opens a new episode.
WITH run AS (SELECT max((doc ->> 'window_start')::timestamptz) AS window_start FROM staged_fault),
closed AS (
  UPDATE alerts.fault f SET state = 'closed', closed_at = run.window_start, close_reason = 'quiet'
  FROM run
  WHERE f.state = 'open' AND f.last_seen_at < run.window_start
    AND NOT EXISTS (SELECT 1 FROM seen s WHERE s.component = f.component AND s.condition = f.condition AND s.opened_at < run.window_start)
  RETURNING 1
)
SELECT count(*) AS closed FROM closed \gset

-- Each fault this run saw joins its open episode. With none open, it opens a new one, unless it is only a newer copy
-- of the last episode: nothing seen after that one's last record.
MERGE INTO alerts.fault f
USING (
  SELECT s.*, (SELECT max(p.last_seen_at) FROM alerts.fault p WHERE p.component = s.component AND p.condition = s.condition) AS before,
    (SELECT max(p.closed_at) FROM alerts.fault p WHERE p.component = s.component AND p.condition = s.condition) AS closed_before
  FROM seen s
) s
ON f.component = s.component AND f.condition = s.condition AND f.state = 'open'
WHEN MATCHED AND s.last_seen_at >= f.last_seen_at THEN UPDATE SET
  last_seen_at = s.last_seen_at, state = s.state, treatment = s.treatment, work_link = s.work_link,
  wait_until = s.wait_until, closed_at = s.closed_at, close_reason = s.close_reason
WHEN NOT MATCHED AND s.last_seen_at > coalesce(s.before, '-infinity') THEN
  INSERT (component, condition, state, treatment, opened_at, last_seen_at, wait_until, work_link, closed_at, close_reason)
  VALUES (s.component, s.condition, s.state, s.treatment, greatest(s.opened_at, s.closed_before), s.last_seen_at,
    s.wait_until, s.work_link, s.closed_at, s.close_reason);

-- Each new event belongs to its fault's episode that had opened by its time, or else to the fault's first episode.
CREATE TEMP TABLE new_event ON COMMIT DROP AS
SELECT DISTINCT ON (r.source, r.source_id) r.source, r.source_id, r.seen_at, r.component, r.condition, r.severity,
  r.text, r.run_id, r.link, r.sent_to,
  CASE WHEN doc ->> 'fault' IS NOT NULL THEN coalesce(
    (SELECT f.fault_id FROM alerts.fault f WHERE f.component = r.component AND f.condition = doc ->> 'fault'
       AND f.opened_at <= r.seen_at ORDER BY f.opened_at DESC LIMIT 1),
    (SELECT f.fault_id FROM alerts.fault f WHERE f.component = r.component AND f.condition = doc ->> 'fault'
       ORDER BY f.opened_at LIMIT 1)) END AS fault_id
FROM staged_event, jsonb_populate_record(NULL::alerts.event, doc) r
WHERE NOT EXISTS (SELECT 1 FROM alerts.event e WHERE e.source = r.source AND e.source_id = r.source_id)
  -- One already past its retention would come back at each load.
  AND r.seen_at >= now() - interval '90 days'
ORDER BY r.source, r.source_id, r.seen_at;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM new_event n JOIN staged_event s ON s.doc ->> 'source' = n.source AND s.doc ->> 'source_id' = n.source_id
             WHERE s.doc ->> 'fault' IS NOT NULL AND n.fault_id IS NULL) THEN
    RAISE EXCEPTION 'an event names a fault that the run did not write';
  END IF;
END $$;

MERGE INTO alerts.event e
USING new_event s
ON e.source = s.source AND e.source_id = s.source_id
WHEN NOT MATCHED THEN INSERT (source, source_id, seen_at, component, condition, severity, text, run_id, link, sent_to, fault_id)
  VALUES (s.source, s.source_id, s.seen_at, s.component, s.condition, s.severity, s.text, s.run_id, s.link, s.sent_to, s.fault_id);

UPDATE alerts.fault f SET event_count = f.event_count + n.count
FROM (SELECT fault_id, count(*) FROM new_event WHERE fault_id IS NOT NULL GROUP BY 1) n
WHERE f.fault_id = n.fault_id;

INSERT INTO alerts.load (run, events_read, events_new, faults_read, closed)
SELECT :'run', (SELECT count(*) FROM staged_event), (SELECT count(*) FROM new_event), (SELECT count(*) FROM staged_fault), :closed;

DELETE FROM alerts.event WHERE seen_at < now() - interval '90 days';

SELECT json_build_object('step', 'load', 'outcome', 'loaded', 'run', run, 'events_read', events_read,
  'events_new', events_new, 'faults_read', faults_read, 'closed', closed) FROM alerts.load WHERE run = :'run' \g (tuples_only format=unaligned)

COMMIT;

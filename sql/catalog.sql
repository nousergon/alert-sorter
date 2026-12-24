-- The alert catalog: every alert and error event, and the fault episodes they belong to. PostgreSQL 15 or later (MERGE).
-- Run from the folder that holds one run's events.ndjson, faults.ndjson and run.json, as the alert sorter wrote them:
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
  treatment    text        NOT NULL,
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
-- The sorter's outcomes. Set on every load, so a new outcome reaches a table made before it.
ALTER TABLE alerts.fault DROP CONSTRAINT IF EXISTS fault_treatment_check;
ALTER TABLE alerts.fault ADD CONSTRAINT fault_treatment_check
  CHECK (treatment IN ('fix', 'fix-alert', 'person', 'unrouted', 'incident', 'waiting'));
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
CREATE TEMP TABLE staged_run (doc jsonb) ON COMMIT DROP;
\copy staged_fault (doc) FROM 'faults.ndjson' WITH (FORMAT csv, QUOTE E'\x01', DELIMITER E'\x02')
\copy staged_event (doc) FROM 'events.ndjson' WITH (FORMAT csv, QUOTE E'\x01', DELIMITER E'\x02')
\copy staged_run (doc) FROM 'run.json' WITH (FORMAT csv, QUOTE E'\x01', DELIMITER E'\x02')

-- The run's window comes from run.json, so a run that saw no fault still closes the ones gone quiet.
DO $$ BEGIN
  IF (SELECT count(*) <> 1 OR bool_or(doc ->> 'window_start' IS NULL) FROM staged_run) THEN
    RAISE EXCEPTION 'run.json holds no window_start';
  END IF;
END $$;
CREATE TEMP TABLE run_window ON COMMIT DROP AS SELECT (doc ->> 'window_start')::timestamptz AS window_start FROM staged_run;

-- Each episode this run saw, oldest first per fault: an alarm that clears and fires again in the window is two.
CREATE TEMP TABLE seen ON COMMIT DROP AS
SELECT r.component, r.condition, r.opened_at, r.last_seen_at, r.state, r.treatment, r.work_link, r.wait_until,
  r.closed_at, r.close_reason, row_number() OVER (PARTITION BY r.component, r.condition ORDER BY r.opened_at) AS nth
FROM staged_fault, jsonb_populate_record(NULL::alerts.fault, doc) r;

-- Every clear the run saw, also of an alert whose firing was before the window: it closes the stored open episode it
-- comes after, unless this run saw the fault fire again before the clear (then the clear ended only one of its alerts).
-- A clear with no condition is a check's result in time: it ends each finding condition of that check it no longer
-- raises, found by its events' identity `<condition>:<check>:<condition>@` (the sorter's tagged()).
-- A clear with reason `retired` is a component whose registry row is retired: each of its open episodes closes.
WITH clear AS (
  SELECT f.fault_id, max(c.cleared_at) AS cleared_at, max(c.reason) AS reason
  FROM staged_run,
    jsonb_to_recordset(coalesce(doc -> 'clears', '[]'))
      AS c (component text, condition text, cleared_at timestamptz, "check" text, raised text[], reason text),
    alerts.fault f
  WHERE f.state = 'open' AND f.component = c.component
    AND (c.reason = 'retired' OR c.cleared_at > f.last_seen_at
      AND (f.condition = c.condition OR (c.condition IS NULL AND NOT f.condition = ANY (c.raised) AND EXISTS (
        SELECT 1 FROM alerts.event e WHERE e.fault_id = f.fault_id AND e.source = 'checks'
          AND starts_with(e.source_id, f.condition || ':' || c."check" || ':' || f.condition || '@'))))
      AND NOT EXISTS (SELECT 1 FROM seen s WHERE s.component = f.component AND s.condition = f.condition AND s.opened_at < c.cleared_at))
  GROUP BY f.fault_id
), cleared AS (
  UPDATE alerts.fault f SET state = 'closed', closed_at = greatest(c.cleared_at, f.last_seen_at),
    close_reason = coalesce(c.reason, 'cleared')
  FROM clear c WHERE f.fault_id = c.fault_id
  RETURNING 1
)
SELECT count(*) AS cleared FROM cleared \gset

-- The sorter's window is its quiet time. An open episode last seen before the window has been quiet that long, unless
-- this run still sees the fault from before the window (a check whose bad result is old). It closes first, so a record
-- in the window opens a new episode.
WITH closed AS (
  UPDATE alerts.fault f SET state = 'closed', closed_at = w.window_start, close_reason = 'quiet'
  FROM run_window w
  WHERE f.state = 'open' AND f.last_seen_at < w.window_start
    AND NOT EXISTS (SELECT 1 FROM seen s WHERE s.component = f.component AND s.condition = f.condition AND s.opened_at < w.window_start)
  RETURNING 1
)
SELECT count(*) AS closed FROM closed \gset

-- Each episode this run saw joins the stored episode it overlaps: the latest one of its fault that opened by its last
-- record and was still open at its start. With none, it opens a new one, unless it is only a copy of an older episode:
-- nothing in it after the fault's last stored record. Episodes go in their order, so the first closes before the next opens.
DO $$
DECLARE
  n bigint;
BEGIN
  FOR n IN SELECT DISTINCT nth FROM seen ORDER BY nth LOOP
    MERGE INTO alerts.fault f
    USING (
      SELECT s.*,
        (SELECT p.fault_id FROM alerts.fault p WHERE p.component = s.component AND p.condition = s.condition
           AND p.opened_at <= s.last_seen_at AND (p.state = 'open' OR p.closed_at >= s.opened_at)
         ORDER BY p.opened_at DESC LIMIT 1) AS episode,
        (SELECT max(p.last_seen_at) FROM alerts.fault p WHERE p.component = s.component AND p.condition = s.condition) AS before,
        (SELECT max(p.closed_at) FROM alerts.fault p WHERE p.component = s.component AND p.condition = s.condition) AS closed_before
      FROM seen s WHERE s.nth = n
    ) s
    ON f.fault_id = s.episode
    WHEN MATCHED AND s.last_seen_at >= f.last_seen_at THEN UPDATE SET
      last_seen_at = s.last_seen_at, state = s.state, treatment = s.treatment, work_link = s.work_link,
      wait_until = s.wait_until, closed_at = s.closed_at, close_reason = s.close_reason
    WHEN NOT MATCHED AND s.episode IS NULL AND s.last_seen_at > coalesce(s.before, '-infinity') THEN
      INSERT (component, condition, state, treatment, opened_at, last_seen_at, wait_until, work_link, closed_at, close_reason)
      VALUES (s.component, s.condition, s.state, s.treatment, greatest(s.opened_at, s.closed_before), s.last_seen_at,
        s.wait_until, s.work_link, s.closed_at, s.close_reason);
  END LOOP;
END $$;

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
SELECT :'run', (SELECT count(*) FROM staged_event), (SELECT count(*) FROM new_event), (SELECT count(*) FROM staged_fault), :closed + :cleared;

DELETE FROM alerts.event WHERE seen_at < now() - interval '90 days';

SELECT json_build_object('step', 'load', 'outcome', 'loaded', 'run', run, 'events_read', events_read,
  'events_new', events_new, 'faults_read', faults_read, 'closed', closed) FROM alerts.load WHERE run = :'run' \g (tuples_only format=unaligned)

COMMIT;

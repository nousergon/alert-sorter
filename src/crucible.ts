import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AlertRecord, isObject, type Json, lostRecord, RunError, text } from './log.ts';

/** Crucible's incident records: `<trading day>/<incident>.json`. Its other files there, such as the daily notice's
 * send markers under `daily-notice/`, are no alert. */
const INCIDENT = /^\d{4}-\d{2}-\d{2}[/\\][^/\\]+\.json$/;

/**
 * An alert for each Crucible alert record last seen in the window. Crucible keeps one record per incident,
 * `<trading day>/<incident>.json`, and rewrites it while the incident stays open, so one seen before the window
 * has gone quiet. Its pages reach a person without passing the alert log.
 */
export function readCrucible(folder: string, from: number, now: number): AlertRecord[] {
  const files = (readdirSync(folder, { recursive: true }) as string[]).filter((name) => INCIDENT.test(name)).sort();
  // An empty copy looks like good news, and so does a layout this no longer reads.
  if (files.length === 0) throw new RunError('the Crucible folder holds no alert record');
  return files.flatMap((name): AlertRecord[] => {
    let row: unknown;
    try {
      row = JSON.parse(readFileSync(join(folder, name), 'utf8'));
    } catch {
      row = undefined; // the parser's message quotes the file
    }
    const at = isObject(row) ? Date.parse(text(row.last_observed_utc) || text(row.first_observed_utc)) : Number.NaN;
    if (!isObject(row) || Number.isNaN(at) || !text(row.condition))
      return [{ at: now, detail: lostRecord(`Crucible record ${name}`) }];
    if (at < from || at > now) return [];
    return [{ at, detail: alertOf(row), seen: { source: 'crucible', id: text(row.alert_id) || name } }];
  });
}

function alertOf(row: Json): Json {
  const members = Array.isArray(row.members) ? row.members.filter(isObject) : [];
  const jobs = [...new Set(members.map((member) => text(member.job)).filter(Boolean))];
  // One failed job is the component; a page for several shares one cause and stays Crucible's.
  const component = jobs.length === 1 ? jobs[0] : 'crucible alerts';
  const destination = text(row.destination);
  return {
    runtime: { component_id: component },
    alert_class: `crucible ${text(row.condition)}`,
    identity_key: text(row.incident_key) || text(row.dedup_key) || text(row.alert_id),
    // A deliberate exercise is information, never a fault.
    severity: row.synthetic === true ? 'info' : 'error',
    severity_raw: text(row.condition),
    body: text(row.rendered) || `${text(row.condition)}: ${jobs.join(', ')}`,
    channels: destination && typeof row.sent === 'boolean' ? { [destination]: row.sent } : null,
    // A page for one failed run names it, so the event links to that run's own record.
    ...(members.length === 1 && text(members[0]?.run_id) && { run_id: text(members[0]?.run_id) }),
  };
}

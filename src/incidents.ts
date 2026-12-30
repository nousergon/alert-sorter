import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { type AlertRecord, isObject, type Json, text } from './log.ts';
import type { Component } from './registry.ts';

/**
 * The registry row that every incident record comes from. Each incident has its own tracked issue and
 * is worked by the incident process, so its alerts go to `incident` and are never drafted.
 */
export const INCIDENT_ROW: readonly [key: string, rows: readonly Component[]] = [
  'component_id=incident records',
  [
    {
      id: 'incident records',
      repo: '',
      sourcePaths: [],
      check: '',
      exceptions: [{ name: '', outcome: 'incident', action: 'follow the incident in its own issue' }],
      retired: false,
    },
  ],
];
const SEVERITY: Record<string, string> = { SEV1: 'critical', SEV2: 'critical', SEV3: 'error', SEV4: 'warning' };

/**
 * An alert for each incident in the list that is not closed. A list that can't be read, or that is older
 * than `maxAge`, becomes an alert of its own: an empty or old copy looks like good news.
 */
export function readIncidents(
  path: string,
  now: number,
  maxAge: number,
): { alerts: AlertRecord[]; open?: number; clears?: AlertRecord[] } {
  let list: unknown;
  try {
    list = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    list = undefined; // the parser's message quotes the file
  }
  const rows = isObject(list) && Array.isArray(list.rows) ? list.rows : undefined;
  const at = isObject(list) ? Date.parse(text(list.generated_utc)) : Number.NaN;
  if (
    !rows ||
    Number.isNaN(at) ||
    !rows.every((row) => isObject(row) && text(row.id) && (row.state === 'closed' || text(row.url)))
  )
    return { alerts: [fault(path, now, 'unreadable incident records', 'is no readable incident record list')] };
  if (now - at > maxAge)
    return {
      alerts: [fault(path, now, 'stale incident records', `was written at ${text((list as Json).generated_utc)}`)],
    };
  // Only a closed incident is left out: a state nobody knows may be an open one. A closed one clears its alert.
  const open = (rows as Json[]).filter((row) => row.state !== 'closed');
  const clears = (rows as Json[])
    .filter((row) => row.state === 'closed')
    .map((row) => ({ at: Math.min(at, now), detail: { ...alertOf(row), state: 'cleared' } }));
  return {
    alerts: open.map((row) => ({
      at: Math.min(at, now),
      detail: alertOf(row),
      // Each state of an incident is one event, so a move from open to mitigated is kept.
      seen: {
        source: 'incidents',
        id: `${text(row.id)}:${text(row.state)}`,
        ...(text(row.url) && { link: text(row.url) }),
      },
    })),
    open: open.length,
    clears,
  };
}

function alertOf(row: Json): Json {
  const sev = text(row.sev);
  const age = row.age_days;
  const limit = row.age_limit_days;
  const late = typeof age === 'number' && typeof limit === 'number' && age > limit;
  return {
    runtime: { component_id: INCIDENT_ROW[1][0]?.id },
    alert_class: 'open incident',
    identity_key: text(row.id),
    // An unknown sev keeps its text, so the sorter reports it as no known severity.
    severity: SEVERITY[sev.toUpperCase()] ?? '',
    severity_raw: row.sev ?? null,
    body: [
      `${sev || 'no sev'}: ${text(row.summary) || text(row.title)}`,
      late && `open ${age} days, past its limit of ${limit}`,
      text(row.url),
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

/** With no sender, the sorter gives it to `fix-alert`. */
const fault = (path: string, now: number, condition: string, body: string): AlertRecord => ({
  at: now,
  detail: {
    alert_class: condition,
    identity_key: basename(path),
    severity: 'error',
    severity_raw: 'error',
    body: `${basename(path)} ${body}`,
  },
});

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { isObject, type Json, RunError, text } from './log.ts';

export interface Component {
  readonly id: string;
  /** The service named by a systemd origin, including the service behind a timer. */
  readonly unit?: string;
  readonly repo: string;
  readonly sourcePaths: readonly string[];
  readonly check: string;
  readonly exceptions: readonly Exception[];
  /** Its lifecycle is retired or disabled: its alerts are no fault, and close its open ones. */
  readonly retired: boolean;
}

/** An alert that is not repaired automatically. */
export interface Exception {
  /** The alert's condition, or "" for every alert that no other exception names. */
  readonly name: string;
  readonly outcome: 'incident' | 'person';
  /** The first step for whoever gets it. */
  readonly action: string;
  /** A known wait with an end date: such an entry only waits, and its goes_to and action are not used. */
  readonly wait?: Wait;
  /** The send gate's word for it, as the row gives it: `page`, `silent` or `stored`. */
  readonly send?: string;
}

/** `wait_until` (YYYY-MM-DD, through the end of that day in UTC) and `reason`, as the row gives them. */
export interface Wait {
  readonly until: string;
  readonly reason: string;
}

/** Registry rows, found by name and by the runtime resource that each row says it runs as. */
export type Registry = ReadonlyMap<string, readonly Component[]>;

const RUNTIME_FIELDS = [
  'lambda_function_name',
  'github_workflow_ref',
  'launchd_label',
  'systemd_unit',
  'component_id',
  'cloudwatch_alarm',
];

/** Fields added to a row whose own file can't be changed (its repository is frozen until it is archived). */
export interface RowAddition {
  /** Entries added after the row's own `alerts`. */
  readonly alerts?: readonly Json[];
  /** Names added to the row's own `alias_ids`, for senders that name it otherwise. */
  readonly alias_ids?: readonly string[];
}

/** `extra`: additions by component_id. `unused` names the ones that match no row. */
export function readRegistry(
  folder: string,
  extra: Readonly<Record<string, RowAddition>> = {},
): { registry: Registry; unused: string[] } {
  const rows = readdirSync(folder)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => readRow(folder, name))
    .filter((row) => text(row.component_id) !== ''); // other files can share the folder
  if (rows.length === 0) throw new RunError('the registry has no rows');
  const ids = new Set(rows.map((row) => text(row.component_id)));
  const listOf = (value: unknown): Json[] => (value === undefined ? [] : [value].flat()) as Json[];
  const merged = rows.map((row) => {
    const added = extra[text(row.component_id)];
    if (!added) return row;
    return {
      ...row,
      ...(added.alerts && { alerts: [...listOf(row.alerts), ...added.alerts] }),
      ...(added.alias_ids && { alias_ids: [...listOf(row.alias_ids), ...added.alias_ids] }),
    };
  });
  return { registry: indexRegistry(merged), unused: Object.keys(extra).filter((id) => !ids.has(id)) };
}

function readRow(folder: string, name: string): Json {
  let row: unknown;
  try {
    // YAML warnings can quote private input on stderr even when parsing fails.
    row = parse(readFileSync(join(folder, name), 'utf8'), { uniqueKeys: false, logLevel: 'error' });
  } catch {
    row = undefined; // the parser's message quotes the file
  }
  if (!isObject(row)) throw new RunError(`registry file ${name} is not a readable YAML mapping`);
  return row;
}

export function indexRegistry(rows: readonly Json[]): Registry {
  const found = new Map<string, { component: Component; parent: string }[]>();
  for (const row of rows) {
    const paths = row.source_paths;
    const origin = (text(row.origin).split('#')[0] ?? '').trim();
    const stem = /^systemd:(.+)\.(?:service|timer)$/.exec(origin)?.[1];
    const unit = stem && `${stem}.service`;
    const component = {
      ...(unit && { unit }),
      id: text(row.component_id),
      repo: text(row.owning_repo),
      sourcePaths: Array.isArray(paths) ? paths.map(text).filter((path) => path.trim()) : [],
      check: text(row.check).trim(),
      exceptions: (row.alerts === undefined ? [] : [row.alerts].flat()).filter(handled).map(readException),
      retired: row.lifecycle === 'retired' || row.lifecycle === 'disabled',
    };
    const entry = { component, parent: text(row.parent_component) };
    for (const key of originKeys(row, origin, unit)) found.set(key, [...(found.get(key) ?? []), entry]);
  }
  // A row in service hides a retired one of the same name, and a check that runs inside its parent's process is
  // part of the parent.
  return new Map(
    [...found].map(([key, all]) => {
      const live = all.filter(({ component }) => !component.retired);
      // Rows that are all retired all answer: the alert is no fault, and each row's episodes close.
      const entries = live.length ? live : all;
      return [
        key,
        entries
          .filter(({ parent }) => !entries.some(({ component }) => component.id === parent))
          .map(({ component }) => component),
      ];
    }),
  );
}

/** An entry with only a name and `send` decides whether the alert reaches a person, not who handles it. */
function handled(entry: unknown): boolean {
  if (!isObject(entry)) return true;
  const { goes_to, action, wait_until, reason, send } = entry;
  return [goes_to, action, wait_until, reason].some((field) => field !== undefined) || send === undefined;
}

/** An entry that can't be read still keeps the component's alerts from repair. */
function readException(entry: unknown): Exception {
  const { name, goes_to, action, wait_until, reason, send } = isObject(entry) ? entry : {};
  return {
    name: text(name),
    outcome: goes_to === 'incident' ? 'incident' : 'person',
    action: text(action),
    ...(send !== undefined && { send: text(send) }),
    ...(wait_until !== undefined && { wait: { until: text(wait_until), reason: text(reason).trim() } }),
  };
}

const names = (row: Json): string[] =>
  [row.component_id, ...(Array.isArray(row.alias_ids) ? row.alias_ids : [])].map(String);

function originKeys(row: Json, origin: string, unit: string | undefined): Set<string> {
  const keys = new Set(names(row).map((name) => `component_id=${name}`));
  const agent = /\/Library\/LaunchAgents\/([^/]+)\.plist$/.exec(origin)?.[1];
  if (unit) keys.add(`systemd_unit=${unit}`);
  else if (agent) keys.add(`launchd_label=${agent}`);
  else if (origin.startsWith('aws:lambda:')) keys.add(`lambda_function_name=${origin.slice('aws:lambda:'.length)}`);
  else if (origin.includes('/.github/workflows/')) keys.add(`github_workflow_ref=${origin}`);
  if (origin.includes('lambda') || row.substrate === 'lambda') {
    for (const name of names(row)) keys.add(`lambda_function_name=${name}`);
  }
  // A cloud alarm is the row's whose alert_channel names it, or that has an alerts entry for it.
  for (const [, alarm] of text(row.alert_channel).matchAll(/\bcloudwatch(?:-alarm)?:([^\s,;]+)/g))
    keys.add(`cloudwatch_alarm=${alarm}`);
  // A sender may spell a name with - or _, or give a whole key as the name: each is found by its plain form.
  for (const key of [...keys]) keys.add(plain(key));
  for (const entry of row.alerts === undefined ? [] : [row.alerts].flat())
    if (isObject(entry) && text(entry.name)) keys.add(`cloudwatch_alarm=${text(entry.name)}`);
  return keys;
}

/** A name without its field, unit suffix, case or the choice of - and _: `component_id=praxis_run` is `~praxis-run`. */
const plain = (key: string): string =>
  `~${key
    .replace(/^(?:[a-z_]+=)+/, '')
    .replace(/\.(?:service|timer)$/, '')
    .toLowerCase()
    .replaceAll('_', '-')}`;

const instance = /^(systemd_unit=[^@]+@)(.+)(\.service)$/;

/**
 * The rows of a runtime resource: the one resolver every source goes through. A systemd instance without a row of its
 * own tries its template, then the plain form of the full name and finally the job name.
 */
export const rowsOf = (registry: Registry, key: string): readonly Component[] =>
  registry.get(key) ??
  registry.get(key.replace(instance, '$1$3')) ??
  (key ? registry.get(plain(key)) : undefined) ??
  (key ? registry.get(plain(key.replace(instance, '$2'))) : undefined) ??
  [];

/** The runtime resource that sent a record, as a registry key, or "" when it names none. */
export function runtimeKey(detail: Json): string {
  const runtime = isObject(detail.runtime) ? detail.runtime : {};
  for (const field of RUNTIME_FIELDS) {
    const value = text(runtime[field]);
    if (field === 'github_workflow_ref' && value)
      // owner/repo/.github/workflows/x.yml@ref becomes repo/.github/workflows/x.yml
      return `${field}=${value.replace(/@.*/, '').replace(/^[^/]+\//, '')}`;
    if (value) return `${field}=${value}`;
  }
  return '';
}

/**
 * Entries whose alert reaches nobody: only a `fix` is filed, a `silent` alert is shown nowhere, and a `stored` one only
 * on the console's fault list. That list is where a person's alert may wait (Brian, 2026-12-23), but an incident needs
 * someone now. So: any handled entry that is `silent`, and an incident that is `stored`. Each is `component/name`.
 */
export function unreached(registry: Registry): string[] {
  const components = new Set([...registry.values()].flat());
  return [...components]
    .flatMap((component) =>
      component.exceptions
        .filter(
          (entry) =>
            !entry.wait && (entry.send === 'silent' || (entry.send === 'stored' && entry.outcome === 'incident')),
        )
        .map((entry) => `${component.id}/${entry.name || '*'}`),
    )
    .sort();
}

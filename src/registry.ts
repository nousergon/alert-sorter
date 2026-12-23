import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { isObject, type Json, RunError, text } from './log.ts';

export interface Component {
  readonly id: string;
  readonly repo: string;
  readonly sourcePaths: readonly string[];
  readonly check: string;
  readonly exceptions: readonly Exception[];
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

export function readRegistry(folder: string): { registry: Registry; switchedOff: ReadonlySet<string> } {
  const rows = readdirSync(folder)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => readRow(folder, name))
    .filter((row) => text(row.component_id) !== ''); // other files can share the folder
  if (rows.length === 0) throw new RunError('the registry has no rows');
  const off = rows.filter(({ lifecycle }) => lifecycle === 'retired' || lifecycle === 'disabled');
  return { registry: indexRegistry(rows), switchedOff: new Set(off.flatMap(names)) };
}

function readRow(folder: string, name: string): Json {
  let row: unknown;
  try {
    row = parse(readFileSync(join(folder, name), 'utf8'), { uniqueKeys: false });
  } catch {
    row = undefined; // the parser's message quotes the file
  }
  if (!isObject(row)) throw new RunError(`registry file ${name} is not a readable YAML mapping`);
  return row;
}

export function indexRegistry(rows: readonly Json[]): Registry {
  const found = new Map<string, { component: Component; parent: string }[]>();
  for (const row of rows) {
    if (row.lifecycle === 'retired') continue;
    const paths = row.source_paths;
    const component = {
      id: text(row.component_id),
      repo: text(row.owning_repo),
      sourcePaths: Array.isArray(paths) ? paths.map(text).filter((path) => path.trim()) : [],
      check: text(row.check).trim(),
      exceptions: (row.alerts === undefined ? [] : [row.alerts].flat()).filter(handled).map(readException),
    };
    const entry = { component, parent: text(row.parent_component) };
    for (const key of originKeys(row)) found.set(key, [...(found.get(key) ?? []), entry]);
  }
  // A check that runs inside its parent's process is part of the parent.
  return new Map(
    [...found].map(([key, entries]) => [
      key,
      entries
        .filter(({ parent }) => !entries.some(({ component }) => component.id === parent))
        .map(({ component }) => component),
    ]),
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
  const { name, goes_to, action, wait_until, reason } = isObject(entry) ? entry : {};
  return {
    name: text(name),
    outcome: goes_to === 'incident' ? 'incident' : 'person',
    action: text(action),
    ...(wait_until !== undefined && { wait: { until: text(wait_until), reason: text(reason).trim() } }),
  };
}

const names = (row: Json): string[] =>
  [row.component_id, ...(Array.isArray(row.alias_ids) ? row.alias_ids : [])].map(String);

function originKeys(row: Json): Set<string> {
  const origin = (text(row.origin).split('#')[0] ?? '').trim();
  const keys = new Set(names(row).map((name) => `component_id=${name}`));
  const unit = /^systemd:(.+)\.(?:service|timer)$/.exec(origin)?.[1];
  const agent = /\/Library\/LaunchAgents\/([^/]+)\.plist$/.exec(origin)?.[1];
  if (unit) keys.add(`systemd_unit=${unit}.service`);
  else if (agent) keys.add(`launchd_label=${agent}`);
  else if (origin.startsWith('aws:lambda:')) keys.add(`lambda_function_name=${origin.slice('aws:lambda:'.length)}`);
  else if (origin.includes('/.github/workflows/')) keys.add(`github_workflow_ref=${origin}`);
  if (origin.includes('lambda') || row.substrate === 'lambda') {
    for (const name of names(row)) keys.add(`lambda_function_name=${name}`);
  }
  // A cloud alarm is the row's whose alert_channel names it: the one place that says which alarm watches what.
  for (const [, alarm] of text(row.alert_channel).matchAll(/\bcloudwatch(?:-alarm)?:([^\s,;]+)/g))
    keys.add(`cloudwatch_alarm=${alarm}`);
  return keys;
}

/** The rows of a runtime resource. A systemd instance without a row of its own has its template's. */
export const rowsOf = (registry: Registry, key: string): readonly Component[] =>
  registry.get(key) ?? registry.get(key.replace(/^(systemd_unit=[^@]+@).+(\.service)$/, '$1$2')) ?? [];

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

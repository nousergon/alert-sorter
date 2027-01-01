import { readFileSync } from 'node:fs';
import { type AlertRecord, eventTime, isObject, type Json, lostRecord, RunError, text } from './log.ts';

export const ALARM_WITHOUT_ROW = 'alarm_without_row';

/** The cloud's word for each alarm state, as an alert. Only ALARM is a fault: no data is not a failure by itself. */
const STATES: Record<string, { state: string | null; severity: string }> = {
  ALARM: { state: 'opened', severity: 'error' },
  OK: { state: 'cleared', severity: 'info' },
  INSUFFICIENT_DATA: { state: null, severity: 'info' },
};
/** An alarm's action runs within seconds of its change; later ones belong to a later change. */
const ACTION_WINDOW = 10 * 60_000;

/**
 * An alert for each change of a cloud alarm in the window, and one for each alarm still firing from an older
 * change. The file holds the output of DescribeAlarms (`MetricAlarms`, `CompositeAlarms`) and of
 * DescribeAlarmHistory (`AlarmHistoryItems`, of the types StateUpdate and Action) for the same window.
 */
export function readAlarms(path: string, from: number, now: number): AlertRecord[] {
  return readAlarmSnapshot(path, from, now).records;
}

/** The inventory includes quiet alarms that have no record in the window. */
export function readAlarmSnapshot(path: string, from: number, now: number) {
  let file: unknown;
  try {
    file = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    file = undefined; // the parser's message quotes the file
  }
  const lists = isObject(file) ? [file.MetricAlarms, file.CompositeAlarms ?? [], file.AlarmHistoryItems] : [];
  if (!lists.every(Array.isArray)) throw new RunError('the alarm file is no readable alarm list and history');
  const [metric, composite, history] = lists as unknown[][];
  const inventory = [...(metric ?? []), ...(composite ?? [])];
  const alarms = inventory.filter(isObject);
  // An empty copy looks like good news.
  if (alarms.length === 0) throw new RunError('the alarm file holds no alarm');
  const items = (history ?? []).filter(isObject);
  const actions = items.filter((item) => item.HistoryItemType === 'Action');

  const changes = items
    .filter((item) => item.HistoryItemType === 'StateUpdate')
    .flatMap((item): AlertRecord[] => {
      const name = text(item.AlarmName);
      const at = Date.parse(text(item.Timestamp));
      if (!(at >= from && at <= now)) return [];
      const value = newState(item.HistoryData);
      if (!name || !value) return [{ at, detail: lostRecord(`alarm history of ${name || 'an unnamed alarm'}`) }];
      return [alarmRecord(name, value.state, value.reason, at, at, delivered(actions, name, at))];
    });

  const firing = alarms.flatMap((alarm): AlertRecord[] => {
    const changed = Date.parse(text(alarm.StateTransitionedTimestamp) || text(alarm.StateUpdatedTimestamp));
    // A change in the window is in the history already.
    if (alarm.StateValue !== 'ALARM' || changed >= from) return [];
    const name = text(alarm.AlarmName);
    return [alarmRecord(name, 'ALARM', text(alarm.StateReason), now, Number.isNaN(changed) ? now : changed, null)];
  });
  return {
    names: inventory.map((alarm) => (isObject(alarm) ? text(alarm.AlarmName) : '')),
    records: [...changes, ...firing].sort((a, b) => a.at - b.at),
  };
}

/** The bus may deliver a change later than it happened. Only the history tells us about delivery to SNS. */
export function alarmChange(detail: Json): AlertRecord | undefined {
  const name = text(detail.alarmName);
  if (!name.trim() || !isObject(detail.state)) return undefined;
  const value = text(detail.state.value);
  const at = eventTime(detail.state.timestamp);
  if (!Object.hasOwn(STATES, value) || Number.isNaN(at)) return undefined;
  return alarmRecord(name, value, text(detail.state.reason), at, at, null);
}

function newState(data: unknown): { state: string; reason: string } | undefined {
  try {
    const parsed: unknown = JSON.parse(text(data));
    const state = isObject(parsed) && isObject(parsed.newState) ? parsed.newState : {};
    return Object.hasOwn(STATES, text(state.stateValue))
      ? { state: text(state.stateValue), reason: text(state.stateReason) }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the alarm's notification went out after this change: true, false, or null when it has no action. */
function delivered(actions: readonly Json[], name: string, at: number): boolean | null {
  const own = actions.filter((item) => {
    const when = Date.parse(text(item.Timestamp));
    return item.AlarmName === name && when >= at && when - at <= ACTION_WINDOW;
  });
  if (own.length === 0) return null;
  return own.every((item) => text(item.HistorySummary).startsWith('Successfully executed action'));
}

function alarmRecord(
  name: string,
  value: string,
  reason: string,
  at: number,
  changed: number,
  sns: boolean | null,
): AlertRecord {
  const { state, severity } = STATES[value] ?? { state: null, severity: '' };
  return {
    at,
    detail: {
      runtime: { cloudwatch_alarm: name },
      alert_class: name,
      identity_key: name,
      state,
      severity,
      severity_raw: value,
      body: `${name} is ${value}: ${reason}`,
      channels: { sns },
    },
    seen: { source: 'cloudwatch', id: `${name}@${new Date(changed).toISOString()}`, at: changed },
  };
}

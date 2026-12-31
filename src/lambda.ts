import { readFileSync } from 'node:fs';
import { alarmChange } from './alarms.ts';
import { type AlertRecord, isObject, type Json, logRecord, RunError, text } from './log.ts';
import { parseConfig, sortingRules } from './main.ts';
import { readRegistry } from './registry.ts';
import { sortAlerts } from './sort.ts';

function eventRecord(event: Json): AlertRecord | undefined {
  const { source, detail } = event;
  if (!isObject(detail)) return undefined;
  if (source === 'aws.cloudwatch')
    return event['detail-type'] === 'CloudWatch Alarm State Change' ? alarmChange(detail) : undefined;
  if (source !== undefined && (!text(source).trim() || text(source).startsWith('aws.'))) return undefined;
  if (!isObject(detail.runtime) && !text(detail.alert_class).trim() && !text(detail.source).trim()) return undefined;
  if (!text(detail.severity).trim() && detail.state !== 'cleared') return undefined;
  return logRecord(event);
}

function classify(path: string, record: AlertRecord) {
  try {
    const config = parseConfig(readFileSync(path, 'utf8'));
    const { registry } = readRegistry(config.registry, config.rows);
    const { observed } = sortAlerts([record], registry, sortingRules(config, record.at));
    return observed[0];
  } catch {
    // File errors and even configuration diagnostics can quote private input.
    throw new RunError('could not classify event with the sorter configuration');
  }
}

export async function handler(event: unknown) {
  const path = process.env.ALERT_SORTER_CONFIG;
  if (!path) throw new RunError('ALERT_SORTER_CONFIG is required');
  if (!isObject(event) || typeof event.id !== 'string' || !event.id.trim())
    throw new RunError('missing EventBridge id');
  const record = eventRecord(event);
  if (!record?.seen) throw new RunError('invalid or unsupported EventBridge event');

  const item = classify(path, record);
  if (!item) throw new RunError('no decision');
  const decision = {
    run_id: event.id,
    source: record.seen.source,
    source_id: record.seen.id,
    component: item.component,
    condition: item.condition,
    outcome: record.detail.state === 'cleared' ? 'cleared' : (item.firing?.outcome ?? 'informational'),
  };
  console.log(JSON.stringify(decision));
  return decision;
}

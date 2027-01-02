import { readFileSync } from 'node:fs';
import { type createDelivery, parseMode, type Receipt } from './alarm-delivery.ts';
import { alarmChange } from './alarms.ts';
import { type AlertRecord, isObject, type Json, logRecord, RunError, text } from './log.ts';
import { parseConfig, sortingRules } from './main.ts';
import { readParameter } from './parameter.ts';
import { readRegistry, rowsOf, runtimeKey } from './registry.ts';
import { registryRule, SEVERITIES, sortAlerts } from './sort.ts';

function eventRecord(event: Json): AlertRecord | undefined {
  const { source, detail } = event;
  if (!isObject(detail)) return undefined;
  if (source === 'aws.cloudwatch')
    return event['detail-type'] === 'CloudWatch Alarm State Change' ? alarmChange(detail) : undefined;
  if (source !== undefined && (!text(source).trim() || text(source).startsWith('aws.'))) return undefined;
  if (!isObject(detail.runtime) && !text(detail.alert_class).trim() && !text(detail.source).trim()) return undefined;
  return logRecord(event);
}

function classify(path: string, record: AlertRecord) {
  try {
    const config = parseConfig(readFileSync(path, 'utf8'));
    const { registry } = readRegistry(config.registry, config.rows);
    const { observed } = sortAlerts([record], registry, sortingRules(config, record.at));
    return { item: observed[0], registry };
  } catch {
    // File errors and even configuration diagnostics can quote private input.
    throw new RunError('could not classify event with the sorter configuration');
  }
}

function unresolved(delivery_rule: string) {
  return { delivery: 'unresolved', delivery_rule };
}

function sendRule(name: string, buzz: boolean, path = process.env.ALERT_SORTER_SEND_INDEX) {
  if (!path?.trim()) return unresolved('send_index_not_configured');
  let index: unknown;
  try {
    index = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return unresolved(error instanceof SyntaxError ? 'invalid_send_index' : 'unreadable_send_index');
  }
  if (!isObject(index) || index.schema_version !== 1) return unresolved('unsupported_send_index_version');
  if (!isObject(index.kinds)) return unresolved('invalid_send_index');
  if (!Object.hasOwn(index.kinds, name)) return unresolved('missing_alert_class');
  const entry = index.kinds[name];
  const send = isObject(entry) ? entry.send : undefined;
  if (send === 'stored') return { delivery: 'none', delivery_rule: send };
  if (send !== 'page' && send !== 'silent') return unresolved('invalid_send_entry');
  return {
    delivery: send === 'page' && buzz ? 'telegram_page' : 'telegram_silent',
    delivery_rule: send,
  };
}

function deliveryFor(source: string, detail: Json, index?: string) {
  const name = text(detail.alert_class) || text(detail.source);
  if (source === 'cloudwatch') {
    if (detail.severity_raw === 'INSUFFICIENT_DATA') return { delivery: 'none', delivery_rule: 'insufficient_data' };
    return sendRule(name, detail.state === 'opened', index);
  }
  if (source !== 'alert log' || detail.handed_over !== true) return;
  const rule = sendRule(name, detail.state !== 'cleared', index);
  return rule.delivery === 'unresolved' ? { ...rule, delivery: 'telegram_page' } : rule;
}

interface Rules {
  path: string;
  index: string;
  rules_from: string;
}

function decide(event: unknown, rules?: Rules) {
  const path = rules?.path ?? process.env.ALERT_SORTER_CONFIG;
  if (!path) throw new RunError('ALERT_SORTER_CONFIG is required');
  if (!isObject(event) || typeof event.id !== 'string' || !event.id.trim())
    throw new RunError('missing EventBridge id');
  const record = eventRecord(event);
  if (!record?.seen) throw new RunError('invalid or unsupported EventBridge event');

  const { item, registry } = classify(path, record);
  if (!item) throw new RunError('no decision');
  const decision = {
    run_id: event.id,
    source: record.seen.source,
    source_id: record.seen.id,
    component: item.component,
    condition: item.condition,
    outcome: record.detail.state === 'cleared' ? 'cleared' : (item.firing?.outcome ?? 'informational'),
    ...deliveryFor(record.seen.source, record.detail, rules?.index),
  };
  return { decision, registry, record, severity: item.severity };
}

/** A `{key}` in the address stands for the secret that ALERT_SORTER_HEALTH_PING_KEY_PARAM names. */
async function healthPing(value: string, param = process.env.ALERT_SORTER_HEALTH_PING_KEY_PARAM) {
  const keyed = value.includes('{key}');
  if (keyed && !param?.trim()) return 'invalid_config';
  let url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.username || url.password) return 'invalid_config';
  try {
    if (keyed && param) url = new URL(value.replace('{key}', encodeURIComponent(await readParameter(param))));
    const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2000) });
    return response.ok ? 'accepted' : 'failed';
  } catch {
    return 'failed';
  }
}

export function createHandler(deliver?: ReturnType<typeof createDelivery>) {
  return async (event: unknown, rules?: Rules) => {
    const { decision, registry, record, severity } = decide(event, rules);
    const { delivery } = decision;
    let delivery_result: Receipt | undefined;
    if (deliver && (delivery === 'telegram_page' || delivery === 'telegram_silent')) {
      const { detail } = record;
      try {
        if (decision.source === 'alert log') {
          delivery_result = await deliver({
            ...decision,
            delivery,
            body: text(detail.body),
            parse_mode: parseMode(detail.parse_mode),
            severity: severity === 'info' || SEVERITIES.includes(severity) ? severity : 'unknown',
          });
        } else {
          const rows = rowsOf(registry, runtimeKey(detail));
          const { action } = registryRule(rows.length === 1 ? rows[0] : undefined, [decision.condition], record.at);
          const state = detail.state === 'cleared' ? 'cleared' : 'opened';
          delivery_result = await deliver({ ...decision, delivery, state, action });
        }
      } catch {
        console.log(JSON.stringify({ ...decision, delivery_result: 'unknown' }));
        throw new RunError('could not record alarm delivery');
      }
    }
    const result = { ...decision, ...(delivery_result && { delivery_result }) };
    console.log(JSON.stringify({ ...result, rules_from: rules?.rules_from }));
    if (delivery_result !== undefined && delivery_result !== 'accepted') throw new RunError(delivery_result);
    const url = process.env.ALERT_SORTER_HEALTH_PING_URL;
    const { detail } = record;
    if (
      url !== undefined &&
      decision.outcome === 'informational' &&
      isObject(event) &&
      event.source === 'alert-sorter.probe' &&
      isObject(detail.runtime) &&
      detail.runtime.component_id === 'alert-sorter-health-probe' &&
      detail.alert_class === 'sorter_health_probe' &&
      detail.severity === 'info'
    ) {
      // For alert events logRecord takes at from eventTime(event.time).
      const age = Date.now() - record.at;
      if (age >= 0 && age <= 60_000)
        console.log(JSON.stringify({ run_id: decision.run_id, health_ping: await healthPing(url) }));
    }
    return result;
  };
}

export const handler = createHandler();

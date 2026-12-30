import { alarmRecord } from './alarms.ts';
import { type AlertRecord, isObject, type Json, text } from './log.ts';

/** The catalog's name for this source. */
const SOURCE = 'mail topic';
/** A sender writes to the log within seconds of its message on a topic. */
const COPY_WINDOW = 10 * 60_000;

/**
 * A message of a cloud notification topic (Amazon SNS), as an alert. A topic's messages state no severity: each was
 * sent to alert a person, so it counts as an error. A message about a pipeline's run belongs to that pipeline, a cloud
 * alarm's to the alarm, where it joins the change that was read from the cloud, and any other to the topic itself.
 */
export function topicMessage(value: Json): AlertRecord | undefined {
  const at = Date.parse(text(value.Timestamp));
  const id = text(value.MessageId);
  const topic = text(value.TopicArn).split(':').at(-1);
  if (!topic || !id || Number.isNaN(at)) return undefined;
  const body = text(value.Message);
  const parts = fields(body);
  const seen = { source: SOURCE, id };
  const alarm = text(parts.AlarmName);
  if (alarm)
    return { ...alarmRecord(alarm, text(parts.NewStateValue), text(parts.NewStateReason), at, at, true), seen };
  const pipeline = /:execution:([^:\s]+):/.exec(body)?.[1];
  const first = (text(parts.message) || body).split(/\. |\n/, 1)[0] ?? '';
  return {
    at,
    detail: {
      runtime: pipeline ? { component_id: pipeline } : { sns_topic: topic },
      // A subject may carry a run's id or date, which would make each message another fault.
      alert_class: (text(value.Subject) || text(parts.kind)).replace(/\S*\d{4}\S*/g, '').trim() || 'message',
      source: first,
      identity_key: first,
      severity: 'error',
      severity_raw: 'error',
      body,
    },
    seen,
  };
}

function fields(message: string): Json {
  try {
    const value: unknown = JSON.parse(message);
    return isObject(value) ? value : {};
  } catch {
    return {}; // plain text
  }
}

/**
 * A sender that wrote to the log says there whether it also sent the message to a topic (`channels.sns`). That one
 * message, `[SEVERITY] source: text`, is information, because the alert is read from the log. Each record in the log
 * accounts for one message at most, so another alert is never taken for a copy.
 */
export function markCopies(records: readonly AlertRecord[]): AlertRecord[] {
  const marked = [...records];
  for (const { at, detail, seen } of records) {
    const source = text(detail.source);
    if (!source || seen?.source === SOURCE || !isObject(detail.channels) || detail.channels.sns !== true) continue;
    // The rest of the text can differ: the sender adds lines to what it sends.
    const line = `${source}: ${firstLine(text(detail.body))}`;
    const found = marked.findIndex(
      (record) =>
        record.seen?.source === SOURCE &&
        record.detail.severity === 'error' &&
        Math.abs(record.at - at) <= COPY_WINDOW &&
        firstLine(text(record.detail.body)).replace(/^\[\w+\] (.+?: )(?:RESOLVED — )?/, '$1') === line,
    );
    const copy = marked[found];
    if (copy) marked[found] = { ...copy, detail: { ...copy.detail, severity: 'info', severity_raw: 'info' } };
  }
  return marked;
}

const firstLine = (value: string) => value.split('\n', 1)[0] ?? '';

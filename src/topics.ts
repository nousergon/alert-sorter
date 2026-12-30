import { type AlertRecord, isObject, type Json, text } from './log.ts';

/** The catalog's name for this source. */
const SOURCE = 'mail topic';

/**
 * A message of a cloud notification topic (Amazon SNS), as an alert. A topic's messages state no severity: each was
 * sent to alert a person, so it counts as an error. A message about a pipeline's run belongs to that pipeline, any
 * other to the topic itself. A cloud alarm's message is information, because the alarm is read on its own.
 */
export function topicMessage(value: Json): AlertRecord | undefined {
  const at = Date.parse(text(value.Timestamp));
  const id = text(value.MessageId);
  const topic = text(value.TopicArn).split(':').at(-1);
  if (!topic || !id || Number.isNaN(at)) return undefined;
  const raw = text(value.Message);
  const parts = fields(raw);
  const alarm = text(parts.AlarmName);
  const body = alarm ? `${alarm} is ${text(parts.NewStateValue)}` : text(parts.message) || raw;
  const pipeline = /:execution:([^:\s]+):/.exec(raw)?.[1];
  const first = body.split(/\. |\n/, 1)[0] ?? '';
  const severity = alarm ? 'info' : 'error';
  return {
    at,
    detail: {
      runtime: pipeline ? { component_id: pipeline } : { sns_topic: topic },
      // A subject may carry a run's id or date, which would make each message another fault.
      alert_class: (text(value.Subject) || text(parts.kind)).replace(/\S*\d{4}\S*/g, '').trim() || 'message',
      source: first,
      identity_key: first,
      severity,
      severity_raw: severity,
      body,
    },
    seen: { source: SOURCE, id },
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

/** A sender that also wrote to the log is read from there, so its message on a topic is information. */
export function markCopies(records: readonly AlertRecord[]): AlertRecord[] {
  const logged = records.flatMap(({ detail }) => {
    const start = text(detail.body).slice(0, 200).trim();
    return start && isObject(detail.channels) && detail.channels.sns === true ? [start] : [];
  });
  return records.map((record) =>
    record.seen?.source === SOURCE && logged.some((start) => text(record.detail.body).includes(start))
      ? { ...record, detail: { ...record.detail, severity: 'info', severity_raw: 'info' } }
      : record,
  );
}

import { type AlertRecord, isObject, type Json, text } from './log.ts';

/**
 * A message of a cloud notification topic (Amazon SNS), as an alert. One that names a pipeline's run belongs to that
 * pipeline and is called by its first sentence, so two failing steps are two faults. Any other belongs to the topic
 * and is called by its subject. Topics state no severity: a message was sent to alert a person, so it is an error,
 * unless its subject is one of those that also come in another way.
 */
export function topicMessage(value: Json, readElsewhere: readonly RegExp[]): AlertRecord | undefined {
  const at = Date.parse(text(value.Timestamp));
  const id = text(value.MessageId);
  const topic = text(value.TopicArn).split(':').at(-1);
  const body = text(value.Message);
  if (!topic || !id || !body || Number.isNaN(at)) return undefined;
  const subject = text(value.Subject);
  const parts = fields(body);
  const [, pipeline, run] = /:execution:([^:\s]+):([\w.-]*\w)/.exec(body) ?? [];
  const first = (text(parts.message) || body).split(/\. |\n/, 1)[0]?.slice(0, 300) ?? '';
  const name = (pipeline && plain(first)) || plain(subject || text(parts.kind)) || 'message';
  const severity = readElsewhere.some((pattern) => pattern.test(subject)) ? 'info' : 'error';
  return {
    at,
    detail: {
      runtime: pipeline ? { component_id: pipeline } : { sns_topic: topic },
      alert_class: name,
      identity_key: name,
      severity,
      severity_raw: severity,
      // Not the whole message: a pipeline's can hold its input or an error's raw text. The run and the log have the rest.
      body: [subject, first].filter(Boolean).join(': '),
      ...(run && { run_id: run }),
    },
    seen: { source: 'mail topic', id },
  };
}

/** Without the words that hold a date or an id, which would make each message another fault. */
const plain = (name: string) =>
  name
    .replace(/[^\s"',{}]*(?:\d{4}|[0-9a-f]{8})[^\s"',{}]*/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

function fields(body: string): Json {
  try {
    const value: unknown = JSON.parse(body);
    return isObject(value) ? value : {};
  } catch {
    return {}; // plain text
  }
}

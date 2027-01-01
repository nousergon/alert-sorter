export type Receipt = 'accepted' | 'rejected' | 'unknown';

interface Receipts {
  /** Atomically reserve a new key. Return unknown for an existing, unsettled claim. */
  claim(key: string): Promise<'new' | Receipt>;
  settle(key: string, result: Receipt): Promise<void>;
}

export function parseMode(value: unknown) {
  return value === 'HTML' || value === 'Markdown' ? value : undefined;
}

type ParseMode = ReturnType<typeof parseMode>;

type Decision = {
  source: string;
  source_id: string;
  component: string;
  condition: string;
  delivery: 'telegram_page' | 'telegram_silent';
} & ({ state: 'opened' | 'cleared'; action: string } | { body: string; severity: string; parse_mode?: ParseMode });

function message(decision: Decision) {
  const { component, condition } = decision;
  if ('action' in decision) return `${component}: ${condition} ${decision.state}\n${decision.action}`;
  const { body, severity } = decision;
  const value = body.trim() ? body : `${component}: ${condition} ${severity}`;
  const limit = 4000;
  const characters = Array.from(value);
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : value;
}

export type Send = (text: string, silent: boolean, parse_mode?: ParseMode) => Promise<{ ok: boolean }>;

export function createDelivery(send: Send, receipts: Receipts) {
  return async (decision: Decision): Promise<Receipt> => {
    const { source, source_id, delivery } = decision;
    const key = JSON.stringify([source, source_id]);
    const claim = await receipts.claim(key);
    if (claim !== 'new') return claim === 'accepted' || claim === 'rejected' ? claim : 'unknown';

    let result: Receipt = 'unknown';
    try {
      const mode = 'body' in decision ? decision.parse_mode : undefined;
      const { ok } = await send(message(decision), delivery === 'telegram_silent', mode);
      if (ok === true) result = 'accepted';
      if (ok === false) result = 'rejected';
    } catch {
      // The request may have reached Telegram even if its answer was lost.
    }
    await receipts.settle(key, result);
    return result;
  };
}

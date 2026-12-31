export type Receipt = 'accepted' | 'rejected' | 'unknown';

interface Receipts {
  /** Atomically reserve a new key. Return unknown for an existing, unsettled claim. */
  claim(key: string): Promise<'new' | Receipt>;
  settle(key: string, result: Receipt): Promise<void>;
}

interface Decision {
  source: string;
  source_id: string;
  component: string;
  condition: string;
  state: 'opened' | 'cleared';
  action: string;
  delivery: 'telegram_page' | 'telegram_silent';
}

type Send = (text: string, silent: boolean) => Promise<{ ok: boolean }>;

export function createDelivery(send: Send, receipts: Receipts) {
  return async (decision: Decision): Promise<Receipt> => {
    const { source, source_id, component, condition, state, action, delivery } = decision;
    const key = JSON.stringify([source, source_id]);
    const claim = await receipts.claim(key);
    if (claim !== 'new') return claim === 'accepted' || claim === 'rejected' ? claim : 'unknown';

    let result: Receipt = 'unknown';
    try {
      const { ok } = await send(`${component}: ${condition} ${state}\n${action}`, delivery === 'telegram_silent');
      if (ok === true) result = 'accepted';
      if (ok === false) result = 'rejected';
    } catch {
      // The request may have reached Telegram even if its answer was lost.
    }
    await receipts.settle(key, result);
    return result;
  };
}

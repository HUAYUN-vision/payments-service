/**
 * `USDT_TON_API_URL` может быть TonAPI или TonCenter v2 (`/api/v2/jsonRPC`).
 * TonCenter читаем через TonClient.getTransactions на этом же URL.
 * Индекс `/api/v3/jetton/transfers` на этом ключе отвечает 500 timeout.
 */
export function isToncenterBase(base: string): boolean {
  try {
    const host = new URL(base).hostname.toLowerCase();
    return host === 'toncenter.com' || host.endsWith('.toncenter.com');
  } catch {
    return false;
  }
}

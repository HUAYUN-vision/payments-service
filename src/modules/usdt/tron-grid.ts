/** Страница TronGrid `/v1/accounts/{address}/transactions/trc20`. Больше 200 не отдают. */
export const TRON_PAGE_LIMIT = 200;

/** Входящий TRC-20 Transfer. Сумма — в минимальных единицах токена. */
export type TronTransfer = {
  blockTimestamp: bigint;
  txId: string;
  contract: string;
  from: string;
  to: string;
  amount: bigint;
};

export type TronTrc20Page = {
  transfers: TronTransfer[];
  /** Есть, пока TronGrid не отдал хвост диапазона. Следующий запрос повторяет те же фильтры. */
  fingerprint?: string;
};

/** Собирает URL TronGrid. Ключ сюда не входит: он уходит заголовком `TRON-PRO-API-KEY`. */
export function tronEndpoint(base: string, path: string, query?: Record<string, string>): string {
  const root = base.trim().endsWith('/') ? base.trim() : `${base.trim()}/`;
  const url = new URL(path.replace(/^\//, ''), root);
  for (const [name, value] of Object.entries(query ?? {})) {
    url.searchParams.set(name, value);
  }
  return url.toString();
}

/**
 * Разбирает страницу TRC-20.
 * `Approval` — не перевод, его пропускаем. Кривая запись `Transfer` бросает ошибку:
 * курсор через такую страницу не перешагивает.
 */
export function parseTronTrc20(payload: unknown): TronTrc20Page {
  if (!isRecord(payload)) throw new Error('TRON response is missing');
  if (payload.success !== true) {
    throw new Error(`TRON trc20 failed: ${errorDetail(payload.error ?? payload.message)}`);
  }
  if (!Array.isArray(payload.data)) throw new Error('TRON transfers are missing');

  const transfers: TronTransfer[] = [];
  for (const item of unknownItems(payload.data)) {
    const transfer = readTransfer(item);
    if (transfer) transfers.push(transfer);
  }
  return { transfers, fingerprint: readFingerprint(payload.meta) };
}

/** `wallet/getnowblock` и `wallet/getblockbynum`: номер блока и его время в миллисекундах. */
export function readTronBlock(payload: unknown): { number: bigint; timestamp: bigint } {
  if (!isRecord(payload) || !isRecord(payload.block_header)) {
    throw new Error('TRON block is missing');
  }
  const raw = payload.block_header.raw_data;
  if (!isRecord(raw)) throw new Error('TRON block is missing');
  return {
    number: readInteger(raw.number, 'TRON block number is missing'),
    timestamp: readInteger(raw.timestamp, 'TRON block timestamp is missing'),
  };
}

function readTransfer(value: unknown): TronTransfer | null {
  if (!isRecord(value)) throw new Error('TRON transfer is missing');
  if (value.type !== 'Transfer') return null;
  return {
    blockTimestamp: readInteger(value.block_timestamp, 'TRON block timestamp is missing'),
    txId: readTxId(value.transaction_id),
    contract: readAddress(readTokenAddress(value.token_info), 'TRON token is missing'),
    from: readAddress(value.from, 'TRON sender is missing'),
    to: readAddress(value.to, 'TRON recipient is missing'),
    amount: readAmount(value.value),
  };
}

function readTokenAddress(value: unknown): unknown {
  if (!isRecord(value)) throw new Error('TRON token is missing');
  return value.address;
}

function readFingerprint(meta: unknown): string | undefined {
  if (!isRecord(meta) || typeof meta.fingerprint !== 'string') return undefined;
  const fingerprint = meta.fingerprint.trim();
  return fingerprint || undefined;
}

function readTxId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error('TRON transaction id is missing');
  }
  return value.toLowerCase();
}

function readAddress(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(label);
  return value.trim();
}

function readAmount(value: unknown): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('TRON amount is missing');
  return BigInt(value);
}

function readInteger(value: unknown, label: string): bigint {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  throw new Error(label);
}

function errorDetail(error: unknown): string {
  if (typeof error === 'string') return error.slice(0, 300);
  if (isRecord(error) && typeof error.message === 'string') return error.message.slice(0, 300);
  return 'request failed';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Граница типа: Array.isArray сужает к any[], параметр unknown[] возвращает проверяемые элементы. */
function unknownItems(value: unknown[]): readonly unknown[] {
  return value;
}

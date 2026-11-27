import { Address } from '@ton/core';

/** Входящий jetton из события TonAPI. Сумма — в минимальных единицах токена. */
export type TonJettonTransfer = {
  lt: bigint;
  txHash: string;
  jettonMaster: string | null;
  comment: string | null;
  amount: bigint | null;
  recipient: string | null;
  success: boolean;
};

export type ParsedTonPage = {
  transfers: TonJettonTransfer[];
  /** lt последнего полностью разобранного события. null — курсор двигать некуда. */
  nextCursor: bigint | null;
  /** Дальше по истории есть незавершённое событие. Листать следующую страницу нельзя. */
  incomplete: boolean;
  eventCount: number;
};

type RawEvent = {
  lt: bigint;
  inProgress: boolean;
  transfers: TonJettonTransfer[];
};

/**
 * TonAPI отдаёт один адрес и как UQ…, и как 0:hex.
 * Неразборчивые строки сравниваются как текст, чтобы мусор из API не ронял опрос.
 */
export function sameTonAddress(left: string, right: string): boolean {
  try {
    return Address.parse(left).equals(Address.parse(right));
  } catch {
    return left === right;
  }
}

/**
 * Курсор первого запуска — lt последнего события, которое уже попало в блок.
 * Незавершённое не записываем: иначе следующий опрос возьмёт `after_lt` выше него и пропустит.
 * Пустая история даёт "0": старых переводов нет, новые придут с большим lt.
 */
export function headCursor(body: unknown): string {
  let newest: RawEvent | undefined;
  for (const event of readEvents(body)) {
    if (!newest || event.lt > newest.lt) newest = event;
  }
  if (!newest) return '0';
  if (newest.inProgress && newest.lt > 0n) return (newest.lt - 1n).toString();
  return newest.lt.toString();
}

/**
 * События с lt строго больше курсора, по возрастанию lt.
 * У `/jettons/.../history` нет комментария, поэтому берём account events
 * и действие JettonTransfer: там лежат мастер, сумма, комментарий и статус.
 */
export function parseTonEvents(body: unknown, afterLt: bigint): ParsedTonPage {
  const events = readEvents(body);
  const sorted = events
    .filter((event) => event.lt > afterLt)
    .sort((left, right) => compareLt(left.lt, right.lt));

  const transfers: TonJettonTransfer[] = [];
  let nextCursor: bigint | null = null;
  for (const event of sorted) {
    // Неподтверждённый перевод инвойс не закрывает и курсор через него не перешагивает.
    if (event.inProgress) {
      return { transfers, nextCursor, incomplete: true, eventCount: events.length };
    }
    transfers.push(...event.transfers);
    nextCursor = event.lt;
  }
  return { transfers, nextCursor, incomplete: false, eventCount: events.length };
}

function compareLt(left: bigint, right: bigint): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function readEvents(body: unknown): RawEvent[] {
  if (!isRecord(body) || !Array.isArray(body.events)) {
    throw new Error('TonAPI events are missing');
  }
  const events: RawEvent[] = [];
  for (const item of unknownItems(body.events)) events.push(readEvent(item));
  return events;
}

function readEvent(value: unknown): RawEvent {
  if (!isRecord(value)) throw new Error('TonAPI event is missing');
  const lt = readLt(value.lt);
  const txHash = readTxHash(value.event_id);
  const inProgress = value.in_progress === true;
  if (!Array.isArray(value.actions)) throw new Error('TonAPI actions are missing');

  const transfers: TonJettonTransfer[] = [];
  for (const item of unknownItems(value.actions)) {
    const transfer = readAction(item, lt, txHash);
    if (transfer) transfers.push(transfer);
  }
  return { lt, inProgress, transfers };
}

function readAction(value: unknown, lt: bigint, txHash: string): TonJettonTransfer | null {
  if (!isRecord(value)) throw new Error('TonAPI action is missing');
  if (value.type === 'JettonTransfer') {
    return readJetton(value.JettonTransfer, value.status, lt, txHash, 'amount');
  }
  // Пришло не то количество, что отправили. Это не точная оплата.
  if (value.type === 'FlawedJettonTransfer') {
    return readJetton(value.FlawedJettonTransfer, 'failed', lt, txHash, 'received_amount');
  }
  return null;
}

function readJetton(
  value: unknown,
  status: unknown,
  lt: bigint,
  txHash: string,
  amountKey: 'amount' | 'received_amount',
): TonJettonTransfer {
  if (!isRecord(value)) throw new Error('TonAPI jetton transfer is missing');
  return {
    lt,
    txHash,
    jettonMaster: readJettonMaster(value.jetton),
    comment: readComment(value.comment),
    amount: readAmount(value[amountKey]),
    recipient: readAccount(value.recipient),
    success: status === 'ok',
  };
}

function readLt(value: unknown): bigint {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  throw new Error('TonAPI lt is missing');
}

function readTxHash(value: unknown): string {
  if (typeof value === 'string' && value.length > 0 && value.length <= 128) return value;
  throw new Error('TonAPI event_id is missing');
}

function readAmount(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  return BigInt(value);
}

function readComment(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text.length > 0 ? text : null;
}

function readAccount(value: unknown): string | null {
  if (!isRecord(value)) return null;
  return typeof value.address === 'string' && value.address ? value.address : null;
}

function readJettonMaster(value: unknown): string | null {
  if (typeof value === 'string') return value || null;
  return readAccount(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Граница типа: Array.isArray сужает к any[], параметр unknown[] возвращает проверяемые элементы. */
function unknownItems(value: unknown[]): readonly unknown[] {
  return value;
}

import { Address, Slice, type Transaction } from '@ton/core';
import { USDT_TON_MASTER } from './contracts';
import type { TonJettonTransfer } from './ton-events';

/** TEP-74 transfer_notification. Так же разбирает passimx-vpn-bot. */
const OP_TRANSFER_NOTIFICATION = 0x7362d09c;

/** Сколько транзакций за раз просит TonClient. Тот же размер, что у рабочего бота. */
export const TONCENTER_PAGE = 20;

export type TonHistoryPage = {
  /** Транзакции с lt больше курсора, от старых к новым. */
  transactions: Transaction[];
  /** Новый курсор, если история дочитана до старого. null — двигать некуда. */
  nextCursor: bigint | null;
};

/**
 * getTransactions отдаёт новые транзакции первыми.
 * Листаем назад через lt и hash, пока не упрёмся в курсор.
 * Курсор — это «всё, что не новее, уже разобрано», поэтому без дырки до него его не двигаем.
 */
export async function transactionsAfter(
  load: (opts: { limit: number; lt?: string; hash?: string }) => Promise<Transaction[]>,
  cursor: bigint,
  limit: number,
  maxPages: number,
): Promise<TonHistoryPage> {
  let pageLt: string | undefined;
  let pageHash: string | undefined;
  let connected = false;
  let maxLt = cursor;
  const transactions: Transaction[] = [];

  for (let page = 0; page < maxPages; page++) {
    const batch = await load({ limit, lt: pageLt, hash: pageHash });
    if (batch.length === 0) {
      connected = true;
      break;
    }
    for (const tx of batch) {
      if (tx.lt <= cursor) {
        connected = true;
        break;
      }
      if (tx.lt > maxLt) maxLt = tx.lt;
      transactions.push(tx);
    }
    if (connected || batch.length < limit) {
      connected = true;
      break;
    }
    const oldest = batch[batch.length - 1];
    if (!oldest) break;
    pageLt = oldest.lt.toString();
    pageHash = oldest.hash().toString('base64');
  }

  if (!connected) throw new Error('TON history page budget exhausted before the cursor');
  // Страницы шли от новых к старым, внутри страницы тоже. Разворот даёт порядок оплаты.
  transactions.reverse();
  return { transactions, nextCursor: maxLt > cursor ? maxLt : null };
}

/**
 * Входящее jetton-уведомление на кошелёк приёма.
 * Сумма остаётся в минимальных единицах: у USDT это уже micro.
 * Чужой jetton-кошелёк не равен нашему USDT-кошельку и в сверке не закроет инвойс.
 */
export function parseOwnerTransaction(
  tx: Transaction,
  usdtJettonWallet: Address,
): TonJettonTransfer | null {
  const message = tx.inMessage;
  if (!message || message.info.type !== 'internal' || message.info.bounced) return null;

  const slice = message.body.beginParse();
  if (slice.remainingBits < 32) return null;
  if (slice.loadUint(32) !== OP_TRANSFER_NOTIFICATION) return null;

  const hash = transactionHash(tx);
  const recipient = message.info.dest.toString();
  if (!message.info.src.equals(usdtJettonWallet)) {
    return {
      lt: tx.lt,
      txHash: hash,
      jettonMaster: message.info.src.toString(),
      comment: null,
      amount: null,
      recipient,
      success: transactionSucceeded(tx),
    };
  }

  try {
    slice.loadUintBig(64);
    const amount = slice.loadCoins();
    slice.loadAddress();
    if (slice.remainingBits < 1) throw new Error('payload bit is missing');
    const payload = slice.loadBit() ? slice.loadRef().beginParse() : slice;
    return {
      lt: tx.lt,
      txHash: hash,
      jettonMaster: USDT_TON_MASTER,
      comment: readTextComment(payload),
      amount,
      recipient,
      success: transactionSucceeded(tx),
    };
  } catch (error) {
    throw new Error(`TON ${hash} jetton body is unreadable`, { cause: error });
  }
}

function transactionSucceeded(tx: Transaction): boolean {
  const description = tx.description;
  if (description.type !== 'generic') return false;
  // Жетоны уже на jetton-кошельке. Уведомление несёт 1 nanoton, и кошелёк приёма
  // не тратит на него свой баланс: compute пропускается, тело сообщения на месте.
  if (description.aborted && description.computePhase.type === 'skipped') {
    return (
      description.computePhase.reason === 'no-gas' || description.computePhase.reason === 'no-state'
    );
  }
  if (description.aborted) return false;
  if (description.computePhase.type === 'vm' && !description.computePhase.success) return false;
  if (description.actionPhase && !description.actionPhase.success) return false;
  return true;
}

/** Комментарий кошелька: opcode 0 и хвост строки. Иной payload — не текст счёта. */
function readTextComment(payload: Slice): string | null {
  if (payload.remainingBits < 32) return null;
  if (payload.loadUint(32) !== 0) return null;
  if (payload.remainingBits === 0 && payload.remainingRefs === 0) return null;
  const text = payload.loadStringTail().trim();
  return text || null;
}

function transactionHash(tx: Transaction): string {
  const hash = tx.hash().toString('hex');
  if (!hash || hash.length > 128) throw new Error('TON transaction hash is missing');
  return hash;
}

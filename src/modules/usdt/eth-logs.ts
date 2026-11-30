import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex } from '@noble/hashes/utils';

/** topic0 события ERC-20 Transfer. Считается, а не вписывается, чтобы подпись не разъехалась. */
export const ETH_TRANSFER_TOPIC =
  '0x' + bytesToHex(keccak_256(new TextEncoder().encode('Transfer(address,address,uint256)')));

/** Входящий Transfer из eth_getLogs. Сумма — в минимальных единицах токена. */
export type EthTransfer = {
  blockNumber: bigint;
  logIndex: number;
  txHash: string;
  contract: string;
  from: string;
  to: string;
  amount: bigint;
  removed: boolean;
};

/** 0x + 32 байта: topic для индекса address. */
export function addressToTopic(address: string): string {
  return '0x' + normalizeAddress(address).padStart(64, '0');
}

export function sameEthAddress(left: string, right: string): boolean {
  return normalizeAddress(left) === normalizeAddress(right);
}

/** Количество блоков в hex без ведущих нулей. 0 → 0x0. */
export function hexQuantity(value: bigint): string {
  if (value < 0n) throw new Error('bad hex quantity');
  return '0x' + value.toString(16);
}

export function readHexQuantity(value: unknown): bigint {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw new Error('bad hex quantity');
  }
  return BigInt(value);
}

/**
 * Разбирает result eth_getLogs.
 * Чужое событие пропускается. Кривой лог бросает ошибку: курсор через него не перешагивает.
 */
export function parseEthLogs(result: unknown): EthTransfer[] {
  if (!Array.isArray(result)) throw new Error('Ethereum logs are missing');
  const transfers: EthTransfer[] = [];
  for (const item of unknownItems(result)) {
    const transfer = readLog(item);
    if (transfer) transfers.push(transfer);
  }
  transfers.sort((left, right) => {
    if (left.blockNumber !== right.blockNumber)
      return left.blockNumber < right.blockNumber ? -1 : 1;
    return left.logIndex - right.logIndex;
  });
  return transfers;
}

function readLog(value: unknown): EthTransfer | null {
  if (!isRecord(value)) throw new Error('Ethereum log is missing');
  const topics = readTopics(value.topics);
  const topic0 = topics[0];
  if (typeof topic0 !== 'string' || topic0.toLowerCase() !== ETH_TRANSFER_TOPIC) return null;

  return {
    blockNumber: readHexQuantity(value.blockNumber),
    logIndex: readLogIndex(value.logIndex),
    txHash: readTxHash(value.transactionHash),
    contract: readAddress(value.address),
    from: topicToAddress(topics[1]),
    to: topicToAddress(topics[2]),
    amount: readAmount(value.data),
    removed: readRemoved(value.removed),
  };
}

function readTopics(value: unknown): readonly unknown[] {
  if (!Array.isArray(value) || value.length < 3) throw new Error('Ethereum log topics are missing');
  return unknownItems(value);
}

function topicToAddress(value: unknown): string {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error('Ethereum log topic is missing');
  }
  const hex = value.slice(2).toLowerCase();
  if (!hex.startsWith('0'.repeat(24))) throw new Error('Ethereum log topic is not an address');
  return '0x' + hex.slice(24);
}

function readAddress(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Ethereum address is missing');
  return '0x' + normalizeAddress(value);
}

function normalizeAddress(value: string): string {
  const hex = value.toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{40}$/.test(hex)) throw new Error(`bad Ethereum address "${value}"`);
  return hex;
}

function readTxHash(value: unknown): string {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error('Ethereum transaction hash is missing');
  }
  return value.toLowerCase();
}

function readAmount(value: unknown): bigint {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(value)) {
    throw new Error('Ethereum log amount is missing');
  }
  return BigInt(value);
}

function readLogIndex(value: unknown): number {
  const index = readHexQuantity(value);
  if (index > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Ethereum log index is missing');
  return Number(index);
}

function readRemoved(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === 'boolean') return value;
  throw new Error('Ethereum log removed flag is invalid');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Граница типа: Array.isArray сужает к any[], параметр unknown[] возвращает проверяемые элементы. */
function unknownItems(value: unknown[]): readonly unknown[] {
  return value;
}

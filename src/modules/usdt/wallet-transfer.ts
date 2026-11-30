import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import { sha256 } from '@noble/hashes/sha2';
import { createBase58check } from '@scure/base';
import { keyPairFromSeed } from '@ton/crypto';
import {
  Address,
  beginCell,
  comment,
  external,
  internal,
  SendMode,
  storeMessage,
  type Cell,
} from '@ton/core';
import { WalletContractV4 } from '@ton/ton';
import { USDT_ETHEREUM_CONTRACT, USDT_TRON_CONTRACT } from './contracts';
import { encodeRlp, type RlpItem } from './rlp';
import { withUsdtPrivateKey } from './wallet';

/** TEP-74 jetton transfer. Этот opcode и есть перевод жетона. */
const JETTON_TRANSFER = 0x0f8a7ea5;
/** Ethereum mainnet. Официальный USDT живёт здесь. */
const ETHEREUM_CHAIN_ID = 1n;
/** TriggerSmartContract в protocol.Transaction. */
const TRON_TRIGGER_TYPE = 31n;
const TRANSFER_SELECTOR = keccak_256(
  new TextEncoder().encode('transfer(address,uint256)'),
).subarray(0, 4);
const decodeTron = createBase58check(sha256);
const ETHEREUM_USDT = parseEthereumAddress(USDT_ETHEREUM_CONTRACT);
const TRON_USDT = parseTronAddress(USDT_TRON_CONTRACT);

export type EthereumUsdtTransfer = {
  /** Получатель USDT, не контракт. */
  to: string;
  microUsdt: bigint;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
};

export type TronUsdtTransfer = {
  /** Получатель в Base58, с префиксом T. */
  to: string;
  microUsdt: bigint;
  /** 2 байта: младшие байты номера опорного блока. */
  refBlockBytes: Uint8Array;
  /** 8 байт: середина хеша опорного блока. */
  refBlockHash: Uint8Array;
  /** Миллисекунды. Должны быть позже timestamp. */
  expiration: bigint;
  timestamp: bigint;
  /** Лимит TRX в sun. Без него нода не примет вызов контракта. */
  feeLimit: bigint;
};

export type TonUsdtTransfer = {
  /** Jetton-кошелёк отправителя. Его отдаёт мастер USDT. */
  jettonWallet: string;
  /** Владелец, которому уходят жетоны. */
  to: string;
  microUsdt: bigint;
  seqno: number;
  /**
   * Unix-секунды, до которых сообщение действительно.
   * При seqno 0 контракт v4 пишет сюда 32 единицы и это поле не смотрит.
   */
  validUntil?: number;
  /** Нанотоны, которые кошелёк приложит к переводу на газ. */
  tonAmount: bigint;
  /** Нанотоны, которые jetton-кошелёк перешлёт получателю вместе с уведомлением. */
  forwardTonAmount: bigint;
  comment?: string;
};

export type SignedEthereumTransfer = {
  /** EIP-1559 с префиксом 0x02. Это аргумент eth_sendRawTransaction. */
  raw: string;
};

export type SignedTronTransfer = {
  /** Protobuf Transaction.raw. sha256 от этих байт — txID, их же подписываем. */
  rawData: Uint8Array;
  /** 65 байт: r || s || v, v — recovery id 0 или 1. */
  signature: Uint8Array;
  txId: string;
};

export type SignedTonTransfer = {
  /** BOC внешнего сообщения. Его принимает sendBoc. */
  boc: Buffer;
  /** Публичный ключ Wallet v4R2. Адрес из него совпадает с адресом приёма. */
  publicKey: Uint8Array;
};

/**
 * Подписывает перевод USDT и не хранит ключ.
 * Пакет в сеть не уходит: его можно отдать eth_sendRawTransaction.
 */
export function signEthereumUsdtTransfer(
  password: string,
  transfer: EthereumUsdtTransfer,
): SignedEthereumTransfer {
  const microUsdt = positive('microUsdt', uint256('microUsdt', transfer.microUsdt));
  const nonce = uint256('nonce', transfer.nonce);
  const maxPriorityFeePerGas = uint256('maxPriorityFeePerGas', transfer.maxPriorityFeePerGas);
  const maxFeePerGas = uint256('maxFeePerGas', transfer.maxFeePerGas);
  if (maxFeePerGas < maxPriorityFeePerGas) {
    throw new Error('maxFeePerGas is below maxPriorityFeePerGas');
  }
  const gasLimit = positive('gasLimit', uint256('gasLimit', transfer.gasLimit));
  const data = erc20Transfer(parseEthereumAddress(transfer.to), microUsdt);
  const fields: RlpItem[] = [
    ETHEREUM_CHAIN_ID,
    nonce,
    maxPriorityFeePerGas,
    maxFeePerGas,
    gasLimit,
    ETHEREUM_USDT,
    0n,
    data,
    [],
  ];
  const unsigned = prefixed(encodeRlp(fields));
  return withUsdtPrivateKey(password, 'ethereum', (privateKey) => {
    const signature = secp256k1.sign(keccak_256(unsigned), privateKey, { lowS: true });
    const signed = prefixed(
      encodeRlp([...fields, BigInt(signature.recovery), signature.r, signature.s]),
    );
    return { raw: `0x${Buffer.from(signed).toString('hex')}` };
  });
}

/**
 * Подписывает вызов transfer у TRC-20 USDT.
 * В broadcasttransaction уходят rawData и signature. Ключ не хранится.
 */
export function signTronUsdtTransfer(
  password: string,
  transfer: TronUsdtTransfer,
): SignedTronTransfer {
  const microUsdt = positive('microUsdt', uint256('microUsdt', transfer.microUsdt));
  if (transfer.refBlockBytes.length !== 2) throw new Error('refBlockBytes must be 2 bytes');
  if (transfer.refBlockHash.length !== 8) throw new Error('refBlockHash must be 8 bytes');
  const expiration = uint256('expiration', transfer.expiration);
  const timestamp = uint256('timestamp', transfer.timestamp);
  if (expiration <= timestamp) throw new Error('expiration must be after timestamp');
  const feeLimit = positive('feeLimit', uint256('feeLimit', transfer.feeLimit));
  const data = erc20Transfer(parseTronAddress(transfer.to).subarray(1), microUsdt);

  return withUsdtPrivateKey(password, 'tron', (privateKey) => {
    const rawData = tronRawData({
      owner: tronAddressBytes(privateKey),
      contract: TRON_USDT,
      data,
      refBlockBytes: transfer.refBlockBytes,
      refBlockHash: transfer.refBlockHash,
      expiration,
      timestamp,
      feeLimit,
    });
    const hash = sha256(rawData);
    const signature = secp256k1.sign(hash, privateKey, { lowS: true });
    const compact = signature.toBytes('compact');
    const encoded = new Uint8Array(65);
    encoded.set(compact, 0);
    encoded[64] = signature.recovery;
    return { rawData, signature: encoded, txId: Buffer.from(hash).toString('hex') };
  });
}

/**
 * Подписывает внешнее сообщение Wallet v4R2 с телом jetton transfer.
 * BOC можно отдать в sendBoc. Ключ не хранится.
 */
export function signTonUsdtTransfer(
  password: string,
  transfer: TonUsdtTransfer,
): SignedTonTransfer {
  const microUsdt = positive('microUsdt', uint256('microUsdt', transfer.microUsdt));
  const seqno = uint32('seqno', transfer.seqno);
  const validUntil = seqno === 0 ? undefined : uint32('validUntil', required(transfer.validUntil));
  const tonAmount = positive('tonAmount', transfer.tonAmount);
  if (transfer.forwardTonAmount < 0n) throw new Error('forwardTonAmount must be non-negative');
  const jettonWallet = Address.parse(transfer.jettonWallet);
  const recipient = Address.parse(transfer.to);

  return withUsdtPrivateKey(password, 'ton', (privateKey) => {
    const pair = keyPairFromSeed(Buffer.from(privateKey));
    try {
      const contract = WalletContractV4.create({ workchain: 0, publicKey: pair.publicKey });
      const body = jettonTransferBody({
        microUsdt,
        recipient,
        response: contract.address,
        forwardTonAmount: transfer.forwardTonAmount,
        text: transfer.comment,
      });
      const signed = contract.createTransfer({
        seqno,
        ...(validUntil === undefined ? {} : { timeout: validUntil }),
        secretKey: pair.secretKey,
        sendMode: SendMode.PAY_GAS_SEPARATELY,
        messages: [
          internal({
            to: jettonWallet,
            value: tonAmount,
            bounce: true,
            body,
          }),
        ],
      });
      const message = external({
        to: contract.address,
        init: seqno === 0 ? contract.init : undefined,
        body: signed,
      });
      return {
        boc: beginCell().store(storeMessage(message)).endCell().toBoc(),
        publicKey: Uint8Array.from(pair.publicKey),
      };
    } finally {
      pair.secretKey.fill(0);
    }
  });
}

function jettonTransferBody(args: {
  microUsdt: bigint;
  recipient: Address;
  response: Address;
  forwardTonAmount: bigint;
  text: string | undefined;
}): Cell {
  const payload = beginCell()
    .storeUint(JETTON_TRANSFER, 32)
    .storeUint(0, 64)
    .storeCoins(args.microUsdt)
    .storeAddress(args.recipient)
    .storeAddress(args.response)
    .storeBit(0)
    .storeCoins(args.forwardTonAmount);
  if (args.text === undefined) return payload.storeBit(0).endCell();
  return payload.storeBit(1).storeRef(comment(args.text)).endCell();
}

function tronRawData(args: {
  owner: Uint8Array;
  contract: Uint8Array;
  data: Uint8Array;
  refBlockBytes: Uint8Array;
  refBlockHash: Uint8Array;
  expiration: bigint;
  timestamp: bigint;
  feeLimit: bigint;
}): Uint8Array {
  const trigger = concat([
    protoBytes(1, args.owner),
    protoBytes(2, args.contract),
    protoBytes(4, args.data),
  ]);
  const parameter = concat([
    protoBytes(1, new TextEncoder().encode('type.googleapis.com/protocol.TriggerSmartContract')),
    protoBytes(2, trigger),
  ]);
  const contract = concat([protoVarint(1, TRON_TRIGGER_TYPE), protoBytes(2, parameter)]);
  return concat([
    protoBytes(1, args.refBlockBytes),
    protoBytes(4, args.refBlockHash),
    protoVarint(8, args.expiration),
    protoBytes(11, contract),
    protoVarint(14, args.timestamp),
    protoVarint(18, args.feeLimit),
  ]);
}

/** 21 байт 0x41 + счёт. Тот же keccak, что у адреса TRON. */
function tronAddressBytes(privateKey: Uint8Array): Uint8Array {
  const uncompressed = secp256k1.Point.fromBytes(secp256k1.getPublicKey(privateKey, true)).toBytes(
    false,
  );
  const hash = keccak_256(uncompressed.subarray(1));
  const out = new Uint8Array(21);
  out[0] = 0x41;
  out.set(hash.subarray(hash.length - 20), 1);
  return out;
}

function erc20Transfer(to: Uint8Array, amount: bigint): Uint8Array {
  if (to.length !== 20) throw new Error('ERC-20 recipient must be 20 bytes');
  const data = new Uint8Array(68);
  data.set(TRANSFER_SELECTOR, 0);
  data.set(to, 16);
  data.set(uint256Bytes(amount), 36);
  return data;
}

function prefixed(payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + payload.length);
  out[0] = 0x02;
  out.set(payload, 1);
  return out;
}

function protoBytes(field: number, data: Uint8Array): Uint8Array {
  return concat([protoTag(field, 2), varint(BigInt(data.length)), data]);
}

function protoVarint(field: number, value: bigint): Uint8Array {
  return concat([protoTag(field, 0), varint(value)]);
}

function protoTag(field: number, wire: number): Uint8Array {
  return varint(BigInt((field << 3) | wire));
}

function varint(value: bigint): Uint8Array {
  if (value < 0n) throw new Error('protobuf varint is negative');
  const bytes: number[] = [];
  let rest = value;
  while (rest >= 0x80n) {
    bytes.push(Number(rest & 0x7fn) | 0x80);
    rest >>= 7n;
  }
  bytes.push(Number(rest));
  return Uint8Array.from(bytes);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function uint256Bytes(value: bigint): Uint8Array {
  const hex = value.toString(16).padStart(64, '0');
  return Buffer.from(hex, 'hex');
}

function parseEthereumAddress(address: string): Uint8Array {
  const hex = address.startsWith('0x') || address.startsWith('0X') ? address.slice(2) : address;
  if (!/^[\da-fA-F]{40}$/.test(hex)) throw new Error('invalid Ethereum address');
  return Buffer.from(hex, 'hex');
}

function parseTronAddress(address: string): Uint8Array {
  let payload: Uint8Array;
  try {
    payload = decodeTron.decode(address);
  } catch {
    throw new Error('invalid TRON address');
  }
  if (payload.length !== 21 || payload[0] !== 0x41) throw new Error('invalid TRON address');
  return payload;
}

function uint256(name: string, value: bigint): bigint {
  if (value < 0n || value >= 1n << 256n) throw new Error(`${name} must fit in uint256`);
  return value;
}

function positive(name: string, value: bigint): bigint {
  if (value <= 0n) throw new Error(`${name} must be positive`);
  return value;
}

function uint32(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
    throw new Error(`${name} must fit in uint32`);
  }
  return value;
}

function required(value: number | undefined): number {
  if (value === undefined) throw new Error('validUntil is required when seqno is not zero');
  return value;
}

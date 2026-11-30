import { ed25519 } from '@noble/curves/ed25519';
import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak_256 } from '@noble/hashes/sha3';
import { sha256 } from '@noble/hashes/sha2';
import { createBase58check } from '@scure/base';
import {
  Address,
  beginCell,
  Cell,
  contractAddress,
  loadMessage,
  loadMessageRelaxed,
  SendMode,
} from '@ton/core';
import { WalletContractV4 } from '@ton/ton';
import { USDT_ETHEREUM_CONTRACT, USDT_TRON_CONTRACT } from './contracts';
import { decodeRlp, encodeRlp, type RlpValue } from './rlp';
import { deriveUsdtAddresses, tronAddressFromAccount } from './wallet';
import {
  signEthereumUsdtTransfer,
  signTonUsdtTransfer,
  signTronUsdtTransfer,
} from './wallet-transfer';

const PASSWORD = 'usdt-wallet-v1-test';
const MICRO = 10_500_000n;
const RECIPIENT = `0x${'11'.repeat(20)}`;
const TRON_RECIPIENT = tronAddressFromAccount(Buffer.alloc(20, 0x22));
const JETTON_WALLET = new Address(0, Buffer.alloc(32, 0x22));
const TON_RECIPIENT = new Address(0, Buffer.alloc(32, 0x11));
const VALID_UNTIL = 1_800_000_000;
const TRANSFER_SELECTOR = 'a9059cbb';

describe('USDT wallet transfers', () => {
  const addresses = deriveUsdtAddresses(PASSWORD);

  it('signs an Ethereum mainnet USDT transfer from the derived key', () => {
    const transfer = {
      to: RECIPIENT,
      microUsdt: MICRO,
      nonce: 3n,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 30_000_000_000n,
      gasLimit: 100_000n,
    };
    const signed = signEthereumUsdtTransfer(PASSWORD, transfer);
    expect(signEthereumUsdtTransfer(PASSWORD, transfer).raw).toBe(signed.raw);
    expect(signed.raw.startsWith('0x02')).toBe(true);

    const fields = asList(decodeRlp(Buffer.from(signed.raw.slice(4), 'hex')));
    expect(fields).toHaveLength(12);
    expect(asBigint(fields[0])).toBe(1n);
    expect(asBigint(fields[1])).toBe(transfer.nonce);
    expect(asBigint(fields[2])).toBe(transfer.maxPriorityFeePerGas);
    expect(asBigint(fields[3])).toBe(transfer.maxFeePerGas);
    expect(asBigint(fields[4])).toBe(transfer.gasLimit);
    expect(hex(asBytes(fields[5]))).toBe(USDT_ETHEREUM_CONTRACT.slice(2).toLowerCase());
    expect(asBigint(fields[6])).toBe(0n);
    expect(hex(asBytes(fields[7]))).toBe(transferData(RECIPIENT.slice(2), MICRO));
    expect(asList(fields[8])).toEqual([]);

    const unsigned = prefixed(encodeRlp(fields.slice(0, 9)));
    const recovered = recoverAddress(
      keccak_256(unsigned),
      asBigint(fields[10]),
      asBigint(fields[11]),
      Number(asBigint(fields[9])),
    );
    expect(recovered).toBe(addresses.ethereum.toLowerCase());
  });

  it('signs a TRON USDT transfer from the derived key', () => {
    const transfer = {
      to: TRON_RECIPIENT,
      microUsdt: MICRO,
      refBlockBytes: Uint8Array.from([0x12, 0x34]),
      refBlockHash: Buffer.alloc(8, 0xab),
      expiration: 1_700_000_060_000n,
      timestamp: 1_700_000_000_000n,
      feeLimit: 100_000_000n,
    };
    const signed = signTronUsdtTransfer(PASSWORD, transfer);
    expect(Buffer.from(signTronUsdtTransfer(PASSWORD, transfer).rawData)).toEqual(
      Buffer.from(signed.rawData),
    );
    expect(signed.signature).toHaveLength(65);
    expect(hex(sha256(signed.rawData))).toBe(signed.txId);

    const raw = readProto(signed.rawData);
    expect(Buffer.from(bytesField(raw, 1))).toEqual(Buffer.from(transfer.refBlockBytes));
    expect(Buffer.from(bytesField(raw, 4))).toEqual(Buffer.from(transfer.refBlockHash));
    expect(varintField(raw, 8)).toBe(transfer.expiration);
    expect(varintField(raw, 14)).toBe(transfer.timestamp);
    expect(varintField(raw, 18)).toBe(transfer.feeLimit);

    const contract = readProto(bytesField(raw, 11));
    expect(varintField(contract, 1)).toBe(31n);
    expect(contract.size).toBe(2);
    const parameter = readProto(bytesField(contract, 2));
    expect(Buffer.from(bytesField(parameter, 1)).toString('utf8')).toBe(
      'type.googleapis.com/protocol.TriggerSmartContract',
    );
    const trigger = readProto(bytesField(parameter, 2));
    const owner = decodeTron(addresses.tron);
    expect(Buffer.from(bytesField(trigger, 1))).toEqual(Buffer.from(owner));
    expect(Buffer.from(bytesField(trigger, 2))).toEqual(
      Buffer.from(decodeTron(USDT_TRON_CONTRACT)),
    );
    expect(hex(bytesField(trigger, 4))).toBe(transferData('22'.repeat(20), MICRO));
    expect(trigger.has(3)).toBe(false);

    const recovered = recoverAddress(
      sha256(signed.rawData),
      bytesToBigint(signed.signature.subarray(0, 32)),
      bytesToBigint(signed.signature.subarray(32, 64)),
      signed.signature[64] ?? -1,
    );
    expect(tronAddressFromAccount(Buffer.from(recovered.slice(2), 'hex'))).toBe(addresses.tron);
  });

  it('signs a TON wallet v4 jetton transfer from the derived key', () => {
    const transfer = {
      jettonWallet: JETTON_WALLET.toString(),
      to: TON_RECIPIENT.toString(),
      microUsdt: MICRO,
      seqno: 7,
      validUntil: VALID_UNTIL,
      tonAmount: 50_000_000n,
      forwardTonAmount: 1n,
      comment: 'pay-1',
    };
    const signed = signTonUsdtTransfer(PASSWORD, transfer);
    expect(signTonUsdtTransfer(PASSWORD, transfer).boc.equals(signed.boc)).toBe(true);

    const wallet = WalletContractV4.create({
      workchain: 0,
      publicKey: Buffer.from(signed.publicKey),
    });
    expect(wallet.address.toString({ bounceable: false, urlSafe: true })).toBe(addresses.ton);

    const root = Cell.fromBoc(signed.boc)[0];
    if (!root) throw new Error('empty boc');
    const message = loadMessage(root.beginParse());
    expect(message.info.type).toBe('external-in');
    if (message.info.type !== 'external-in') throw new Error('not external');
    expect(message.info.src).toBeNull();
    expect(message.info.dest.equals(wallet.address)).toBe(true);
    expect(message.init).toBeNull();

    const body = message.body.beginParse();
    const signature = body.loadBuffer(64);
    const signing = beginCell();
    if (body.remainingBits > 0) signing.storeBits(body.loadBits(body.remainingBits));
    while (body.remainingRefs > 0) signing.storeRef(body.loadRef());
    const signingCell = signing.endCell();
    expect(ed25519.verify(signature, signingCell.hash(), signed.publicKey, { zip215: false })).toBe(
      true,
    );

    const slice = signingCell.beginParse();
    expect(slice.loadUint(32)).toBe(698983191);
    expect(slice.loadUint(32)).toBe(VALID_UNTIL);
    expect(slice.loadUint(32)).toBe(transfer.seqno);
    expect(slice.loadUint(8)).toBe(0);
    expect(slice.loadUint(8)).toBe(SendMode.PAY_GAS_SEPARATELY);
    const out = loadMessageRelaxed(slice.loadRef().beginParse());
    expect(out.info.type).toBe('internal');
    if (out.info.type !== 'internal') throw new Error('not internal');
    expect(out.info.dest.equals(JETTON_WALLET)).toBe(true);
    expect(out.info.bounce).toBe(true);
    expect(out.info.value.coins).toBe(transfer.tonAmount);

    const jetton = out.body.beginParse();
    expect(jetton.loadUint(32)).toBe(0x0f8a7ea5);
    expect(jetton.loadUintBig(64)).toBe(0n);
    expect(jetton.loadCoins()).toBe(MICRO);
    expect(jetton.loadAddress().equals(TON_RECIPIENT)).toBe(true);
    expect(jetton.loadAddress().equals(wallet.address)).toBe(true);
    expect(jetton.loadBit()).toBe(false);
    expect(jetton.loadCoins()).toBe(transfer.forwardTonAmount);
    expect(jetton.loadBit()).toBe(true);
    const text = jetton.loadRef().beginParse();
    expect(text.loadUint(32)).toBe(0);
    expect(text.loadStringTail()).toBe('pay-1');
  });

  it('puts state init on the first TON transfer so an undeployed wallet can send', () => {
    const signed = signTonUsdtTransfer(PASSWORD, {
      jettonWallet: JETTON_WALLET.toString(),
      to: TON_RECIPIENT.toString(),
      microUsdt: MICRO,
      seqno: 0,
      tonAmount: 50_000_000n,
      forwardTonAmount: 1n,
    });
    const root = Cell.fromBoc(signed.boc)[0];
    if (!root) throw new Error('empty boc');
    const message = loadMessage(root.beginParse());
    if (message.info.type !== 'external-in') throw new Error('not external');
    if (!message.init?.code || !message.init.data) throw new Error('missing init');
    expect(
      contractAddress(0, { code: message.init.code, data: message.init.data }).toString({
        bounceable: false,
        urlSafe: true,
      }),
    ).toBe(addresses.ton);

    const body = message.body.beginParse();
    const signature = body.loadBuffer(64);
    const signing = beginCell();
    if (body.remainingBits > 0) signing.storeBits(body.loadBits(body.remainingBits));
    while (body.remainingRefs > 0) signing.storeRef(body.loadRef());
    const signingCell = signing.endCell();
    expect(ed25519.verify(signature, signingCell.hash(), signed.publicKey, { zip215: false })).toBe(
      true,
    );
    const slice = signingCell.beginParse();
    expect(slice.loadUint(32)).toBe(698983191);
    expect(slice.loadUint(32)).toBe(0xffffffff);
    expect(slice.loadUint(32)).toBe(0);
  });

  it('rejects an empty password before signing', () => {
    expect(() =>
      signEthereumUsdtTransfer('', {
        to: RECIPIENT,
        microUsdt: MICRO,
        nonce: 0n,
        maxPriorityFeePerGas: 1n,
        maxFeePerGas: 1n,
        gasLimit: 1n,
      }),
    ).toThrow(/empty/);
  });
});

const decodeBase58 = createBase58check(sha256);

function decodeTron(address: string): Uint8Array {
  return decodeBase58.decode(address);
}

function transferData(toHex: string, amount: bigint): string {
  return `${TRANSFER_SELECTOR}${'0'.repeat(24)}${toHex}${amount.toString(16).padStart(64, '0')}`;
}

function recoverAddress(hash: Uint8Array, r: bigint, s: bigint, recovery: number): string {
  const signature = new Uint8Array(65);
  signature[0] = recovery;
  signature.set(pad32(r), 1);
  signature.set(pad32(s), 33);
  const point = secp256k1.Signature.fromBytes(signature, 'recovered').recoverPublicKey(hash);
  const uncompressed = point.toBytes(false);
  const account = keccak_256(uncompressed.subarray(1)).subarray(12);
  return `0x${hex(account)}`;
}

function pad32(value: bigint): Uint8Array {
  return Buffer.from(value.toString(16).padStart(64, '0'), 'hex');
}

function prefixed(payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + payload.length);
  out[0] = 0x02;
  out.set(payload, 1);
  return out;
}

type ProtoField = { kind: 'varint'; value: bigint } | { kind: 'bytes'; value: Uint8Array };

function readProto(bytes: Uint8Array): Map<number, ProtoField> {
  const fields = new Map<number, ProtoField>();
  let offset = 0;
  while (offset < bytes.length) {
    const tag = readVarint(bytes, offset);
    offset = tag.next;
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    if (fields.has(field)) throw new Error(`repeated protobuf field ${field}`);
    if (wire === 0) {
      const value = readVarint(bytes, offset);
      offset = value.next;
      fields.set(field, { kind: 'varint', value: value.value });
      continue;
    }
    if (wire !== 2) throw new Error(`unsupported protobuf wire ${wire}`);
    const length = readVarint(bytes, offset);
    offset = length.next;
    const size = Number(length.value);
    fields.set(field, { kind: 'bytes', value: bytes.subarray(offset, offset + size) });
    offset += size;
  }
  return fields;
}

function bytesField(fields: Map<number, ProtoField>, field: number): Uint8Array {
  const item = fields.get(field);
  if (!item || item.kind !== 'bytes') throw new Error(`protobuf field ${field} is not bytes`);
  return item.value;
}

function varintField(fields: Map<number, ProtoField>, field: number): bigint {
  const item = fields.get(field);
  if (!item || item.kind !== 'varint') throw new Error(`protobuf field ${field} is not a varint`);
  return item.value;
}

function readVarint(bytes: Uint8Array, start: number): { value: bigint; next: number } {
  let value = 0n;
  let shift = 0n;
  let offset = start;
  while (offset < bytes.length) {
    const byte = bytes[offset] ?? 0;
    offset += 1;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: offset };
    shift += 7n;
  }
  throw new Error('protobuf varint is truncated');
}

function asList(value: RlpValue | undefined): RlpValue[] {
  if (Array.isArray(value)) return value;
  throw new Error('expected RLP list');
}

function asBytes(value: RlpValue | undefined): Uint8Array {
  if (value instanceof Uint8Array) return value;
  throw new Error('expected RLP bytes');
}

function asBigint(value: RlpValue | undefined): bigint {
  const bytes = asBytes(value);
  if (bytes.length === 0) return 0n;
  return bytesToBigint(bytes);
}

function bytesToBigint(bytes: Uint8Array): bigint {
  if (bytes.length === 0) return 0n;
  return BigInt(`0x${hex(bytes)}`);
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

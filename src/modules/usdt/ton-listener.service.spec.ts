import { Logger } from '@nestjs/common';
import { Address, beginCell, type Cell, type Transaction } from '@ton/core';
import { JettonMaster, TonClient } from '@ton/ton';
import type { Repository } from 'typeorm';
import type { AppConfigService } from '../../config/app-config.service';
import type { CallbacksService } from '../callbacks/callbacks.service';
import {
  InvoiceEntity,
  InvoiceProvider,
  InvoiceStatus,
  UsdtNetwork,
} from '../database/entities/invoice.entity';
import type { UsdtCursorEntity } from '../database/entities/usdt-cursor.entity';
import { USDT_TON_MASTER } from './contracts';
import { UsdtTonListener } from './ton-listener.service';
import type { UsdtWalletService } from './usdt-wallet.service';

const WALLET = 'UQCSm8yuftis-hKRkt4cMeevPx37C0kGeAOAL65zIl54SFj3';
const INVOICE_ID = '6f1c8c2a-3b4d-4e5f-8a6b-7c8d9e0f1a2b';
const OTHER_ID = '11111111-1111-4111-8111-111111111111';
const TX = 'ab'.repeat(32);

function rawUpper(address: string): string {
  const raw = Address.parse(address).toRawString();
  const [workchain, hex] = raw.split(':');
  return `${workchain}:${hex.toUpperCase()}`;
}

function event(patch: {
  lt: number;
  comment?: string | null;
  amount?: string;
  jetton?: string;
  recipient?: string | null;
  status?: string;
  inProgress?: boolean;
  tx?: string;
}): Record<string, unknown> {
  return {
    event_id: patch.tx ?? TX,
    lt: patch.lt,
    in_progress: patch.inProgress ?? false,
    actions: [
      {
        type: 'JettonTransfer',
        status: patch.status ?? 'ok',
        JettonTransfer: {
          amount: patch.amount ?? '10500000',
          comment: patch.comment === undefined ? INVOICE_ID : patch.comment,
          recipient:
            patch.recipient === null ? undefined : { address: patch.recipient ?? rawUpper(WALLET) },
          jetton: { address: patch.jetton ?? rawUpper(USDT_TON_MASTER) },
        },
      },
    ],
  };
}

function invoice(patch: Partial<InvoiceEntity> = {}): InvoiceEntity {
  return {
    id: INVOICE_ID,
    provider: InvoiceProvider.USDT,
    network: UsdtNetwork.TON,
    status: InvoiceStatus.PENDING,
    amount: 10.5,
    payAmount: 10.5,
    memo: INVOICE_ID,
    externalId: INVOICE_ID,
    ...patch,
  } as InvoiceEntity;
}

describe('UsdtTonListener', () => {
  const env: Record<string, unknown> = {
    USDT_TON_API_URL: 'https://tonapi.test',
    USDT_TON_API_KEY: 'ton-key',
  };
  const config = { get: (key: string) => env[key] } as unknown as AppConfigService;
  const wallet = { addresses: { ton: WALLET, ethereum: '0x', tron: 'T' } } as UsdtWalletService;

  let stored: { network: UsdtNetwork; cursor: string } | null;
  let rows: Map<string, InvoiceEntity>;
  let head: { events: Record<string, unknown>[] };
  let page: { events: Record<string, unknown>[] };
  let fail: boolean;
  let warn: jest.SpiedFunction<Logger['warn']>;
  const markPaid = jest.fn((_provider: InvoiceProvider, externalId: string) => {
    const row = [...rows.values()].find((item) => item.externalId === externalId);
    if (!row || row.status !== InvoiceStatus.PENDING) return false;
    row.status = InvoiceStatus.PAID;
    return true;
  });
  const callbacks = { markPaid } as unknown as CallbacksService;

  const invoices = {
    findOneBy: (where: { memo?: string; id?: string; network?: UsdtNetwork }) => {
      if (where.id) return rows.get(where.id) ?? null;
      if (!where.memo) return null;
      return (
        [...rows.values()].find(
          (row) => row.memo === where.memo && row.network === where.network,
        ) ?? null
      );
    },
    update: (criteria: { id: string; status?: InvoiceStatus }, patch: Partial<InvoiceEntity>) => {
      const row = rows.get(criteria.id);
      if (!row || (criteria.status && row.status !== criteria.status)) return { affected: 0 };
      Object.assign(row, patch);
      return { affected: 1 };
    },
    count: () =>
      [...rows.values()].filter(
        (row) =>
          row.provider === InvoiceProvider.USDT &&
          row.network === UsdtNetwork.TON &&
          row.status === InvoiceStatus.PENDING,
      ).length,
  } as unknown as Repository<InvoiceEntity>;

  const cursors = {
    findOneBy: () => stored,
    insert: (row: { network: UsdtNetwork; cursor: string }) => {
      stored = row;
    },
    update: (_where: unknown, patch: { cursor: string }) => {
      if (stored) stored.cursor = patch.cursor;
      return { affected: 1 };
    },
  } as unknown as Repository<UsdtCursorEntity>;

  const service = new UsdtTonListener(config, wallet, invoices, cursors, callbacks);

  beforeEach(() => {
    stored = { network: UsdtNetwork.TON, cursor: '0' };
    rows = new Map([[INVOICE_ID, invoice()]]);
    head = { events: [] };
    page = { events: [] };
    fail = false;
    env.USDT_TON_API_URL = 'https://tonapi.test';
    env.USDT_TON_API_KEY = 'ton-key';
    markPaid.mockClear();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(global, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const parsed = new URL(url);
      expect((init?.headers as { Authorization?: string }).Authorization).toBe('Bearer ton-key');
      if (fail) return Promise.resolve(new Response('nope', { status: 500 }));
      if (parsed.searchParams.get('sort_order') === 'desc')
        return Promise.resolve(Response.json(head));
      expect(parsed.searchParams.get('subject_only')).toBe('true');
      expect(parsed.searchParams.get('after_lt')).toBe(stored?.cursor ?? null);
      expect(url).toContain(encodeURIComponent(WALLET));
      return Promise.resolve(Response.json(page));
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function warnings(): string {
    return warn.mock.calls.map((call) => call.map((part) => String(part)).join(' ')).join('\n');
  }

  it('starts the cursor at the latest event and pays only a later transfer', async () => {
    stored = null;
    head = {
      events: [event({ lt: 40, comment: INVOICE_ID, tx: 'old' })],
    };
    await service.onModuleInit();
    expect(stored).toEqual({ network: UsdtNetwork.TON, cursor: '40' });
    expect(markPaid).not.toHaveBeenCalled();

    page = { events: [event({ lt: 41, comment: INVOICE_ID, tx: TX })] };
    await service.poll();

    expect(markPaid).toHaveBeenCalledTimes(1);
    expect(markPaid).toHaveBeenCalledWith(InvoiceProvider.USDT, INVOICE_ID);
    expect(rows.get(INVOICE_ID)?.status).toBe(InvoiceStatus.PAID);
    expect(rows.get(INVOICE_ID)?.txHash).toBe(TX);
    expect(stored).toEqual({ network: UsdtNetwork.TON, cursor: '41' });
  });

  it('pays the invoice whose comment matches and leaves the other pending', async () => {
    rows.set(OTHER_ID, invoice({ id: OTHER_ID, memo: OTHER_ID, externalId: OTHER_ID }));
    page = {
      events: [
        event({ lt: 2, comment: 'nope', tx: 'foreign' }),
        event({ lt: 3, comment: INVOICE_ID, tx: TX }),
      ],
    };

    await service.poll();

    expect(markPaid).toHaveBeenCalledTimes(1);
    expect(markPaid).toHaveBeenCalledWith(InvoiceProvider.USDT, INVOICE_ID);
    expect(rows.get(OTHER_ID)?.status).toBe(InvoiceStatus.PENDING);
    expect(warnings()).toContain('comment nope matches no invoice');
    expect(stored?.cursor).toBe('3');
  });

  it('logs a wrong token, a bad amount, a missing comment and a failed transfer', async () => {
    page = {
      events: [
        event({ lt: 2, jetton: rawUpper(WALLET), tx: 'token' }),
        event({ lt: 3, amount: '1', tx: 'amount' }),
        event({ lt: 4, comment: null, tx: 'empty' }),
        event({ lt: 5, status: 'failed', tx: 'fail' }),
      ],
    };

    await service.poll();

    expect(markPaid).not.toHaveBeenCalled();
    expect(rows.get(INVOICE_ID)?.status).toBe(InvoiceStatus.PENDING);
    expect(warnings()).toContain('token token');
    expect(warnings()).toContain('is not USDT');
    expect(warnings()).toContain(`amount 1 != 10500000 for invoice ${INVOICE_ID}`);
    expect(warnings()).toContain('empty has no comment');
    expect(warnings()).toContain('fail failed');
    expect(stored?.cursor).toBe('5');
  });

  it('logs a transfer for a canceled invoice and does not mark it paid', async () => {
    rows.set(INVOICE_ID, invoice({ status: InvoiceStatus.CANCELED }));
    page = { events: [event({ lt: 7, comment: INVOICE_ID })] };

    await service.poll();

    expect(markPaid).not.toHaveBeenCalled();
    expect(rows.get(INVOICE_ID)?.status).toBe(InvoiceStatus.CANCELED);
    expect(rows.get(INVOICE_ID)?.txHash).toBeUndefined();
    expect(warnings()).toContain(`invoice ${INVOICE_ID} is canceled`);
  });

  it('does not pay an outgoing transfer', async () => {
    page = {
      events: [event({ lt: 8, recipient: rawUpper(USDT_TON_MASTER), comment: INVOICE_ID })],
    };

    await service.poll();

    expect(markPaid).not.toHaveBeenCalled();
    expect(warnings()).toBe('');
    expect(stored?.cursor).toBe('8');
  });

  it('keeps the cursor when the next event is still in progress', async () => {
    page = {
      events: [
        event({ lt: 4, comment: 'other', tx: 'seen' }),
        event({ lt: 9, inProgress: true, comment: INVOICE_ID, tx: 'open' }),
      ],
    };

    await service.poll();

    expect(markPaid).not.toHaveBeenCalled();
    expect(stored?.cursor).toBe('4');
    expect(warnings()).not.toContain('open');
  });

  it('does not move the cursor when TonAPI fails', async () => {
    stored = { network: UsdtNetwork.TON, cursor: '5' };
    fail = true;

    await expect(service.poll()).rejects.toThrow('TON API HTTP 500');
    expect(stored.cursor).toBe('5');
    expect(markPaid).not.toHaveBeenCalled();
  });

  it('does nothing when the TON API is not configured', async () => {
    env.USDT_TON_API_URL = undefined;
    await service.poll();
    expect(fetch).not.toHaveBeenCalled();
    expect(markPaid).not.toHaveBeenCalled();
  });

  it('reads TonCenter through getTransactions and pays a later jetton notification', async () => {
    env.USDT_TON_API_URL = 'https://toncenter.com/api/v2/jsonRPC';
    stored = null;
    const owner = Address.parse(WALLET);
    const jettonWallet = new Address(0, Buffer.alloc(32, 7));
    const payment = chainTx(41n, jettonWallet, owner);
    jest.spyOn(JettonMaster.prototype, 'getWalletAddress').mockResolvedValue(jettonWallet);
    jest.spyOn(TonClient.prototype, 'getTransactions').mockImplementation((_address, opts) => {
      if (opts.limit === 1) return Promise.resolve([chainTx(40n, jettonWallet, owner, null)]);
      return Promise.resolve([payment]);
    });

    await service.onModuleInit();
    expect(stored).toEqual({ network: UsdtNetwork.TON, cursor: '40' });
    expect(markPaid).not.toHaveBeenCalled();

    await service.poll();
    expect(fetch).not.toHaveBeenCalled();
    expect(markPaid).toHaveBeenCalledWith(InvoiceProvider.USDT, INVOICE_ID);
    expect(rows.get(INVOICE_ID)?.status).toBe(InvoiceStatus.PAID);
    expect(rows.get(INVOICE_ID)?.txHash).toBe(payment.hash().toString('hex'));
    expect(stored).toEqual({ network: UsdtNetwork.TON, cursor: '41' });
  });

  it('pays a no-gas notification that the cursor already passed', async () => {
    env.USDT_TON_API_URL = 'https://toncenter.com/api/v2/jsonRPC';
    stored = { network: UsdtNetwork.TON, cursor: '100' };
    const owner = Address.parse(WALLET);
    const jettonWallet = new Address(0, Buffer.alloc(32, 7));
    const missed = chainTx(50n, jettonWallet, owner);
    missed.description = {
      type: 'generic',
      aborted: true,
      creditFirst: true,
      computePhase: { type: 'skipped', reason: 'no-gas' },
      destroyed: false,
    };
    jest.spyOn(JettonMaster.prototype, 'getWalletAddress').mockResolvedValue(jettonWallet);
    jest.spyOn(TonClient.prototype, 'getTransactions').mockResolvedValue([missed]);

    await service.poll();

    expect(markPaid).toHaveBeenCalledWith(InvoiceProvider.USDT, INVOICE_ID);
    expect(rows.get(INVOICE_ID)?.status).toBe(InvoiceStatus.PAID);
    expect(rows.get(INVOICE_ID)?.txHash).toBe(missed.hash().toString('hex'));
    expect(stored?.cursor).toBe('100');
  });

  it('does not move the TonCenter cursor when getTransactions fails', async () => {
    env.USDT_TON_API_URL = 'https://toncenter.com/api/v2/jsonRPC';
    stored = { network: UsdtNetwork.TON, cursor: '5' };
    jest
      .spyOn(JettonMaster.prototype, 'getWalletAddress')
      .mockResolvedValue(new Address(0, Buffer.alloc(32, 7)));
    jest.spyOn(TonClient.prototype, 'getTransactions').mockRejectedValue(new Error('timeout'));

    await expect(service.poll()).rejects.toThrow('TON API is unavailable');
    expect(stored.cursor).toBe('5');
    expect(markPaid).not.toHaveBeenCalled();
  });
});

function chainTx(lt: bigint, src: Address, dest: Address, body?: Cell | null): Transaction {
  const hash = Buffer.alloc(32);
  hash.writeBigUInt64BE(lt);
  const payload = beginCell().storeUint(0, 32).storeStringTail(INVOICE_ID).endCell();
  const messageBody =
    body === null
      ? null
      : beginCell()
          .storeUint(0x7362d09c, 32)
          .storeUint(0, 64)
          .storeCoins(10_500_000n)
          .storeAddress(src)
          .storeBit(true)
          .storeRef(payload)
          .endCell();
  return {
    lt,
    hash: () => hash,
    inMessage: messageBody
      ? {
          info: {
            type: 'internal',
            ihrDisabled: true,
            bounce: true,
            bounced: false,
            src,
            dest,
            value: { coins: 0n },
            ihrFee: 0n,
            forwardFee: 0n,
            createdLt: 0n,
            createdAt: 0,
          },
          body: messageBody,
        }
      : undefined,
    description: {
      type: 'generic',
      aborted: false,
      creditFirst: true,
      computePhase: { type: 'vm', success: true },
      actionPhase: { success: true },
      destroyed: false,
    },
  } as Transaction;
}

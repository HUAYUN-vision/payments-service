import { Logger } from '@nestjs/common';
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
import { USDT_TRON_CONTRACT } from './contracts';
import { UsdtTronListener } from './tron-listener.service';
import type { UsdtWalletService } from './usdt-wallet.service';

const ADDRESS = 'TUzoqY6MeeBBx1gkVSSC459NAZMU6cNryp';
const INVOICE_ID = '6f1c8c2a-3b4d-4e5f-8a6b-7c8d9e0f1a2b';
const OTHER_ID = '11111111-1111-4111-8111-111111111111';
const TX = 'ab'.repeat(32);

type Trc20Query = {
  min?: string | null;
  max?: string | null;
  fingerprint?: string | null;
  contract?: string | null;
  onlyTo?: string | null;
  onlyConfirmed?: string | null;
};

type Page = { data: Record<string, unknown>[]; fingerprint?: string };

function blockMs(block: number): number {
  return block * 3000;
}

function transfer(patch: {
  block?: number;
  amount?: string;
  contract?: string;
  to?: string;
  tx?: string;
  type?: string;
}): Record<string, unknown> {
  return {
    transaction_id: patch.tx ?? TX,
    token_info: { address: patch.contract ?? USDT_TRON_CONTRACT, decimals: 6, symbol: 'USDT' },
    block_timestamp: blockMs(patch.block ?? 82),
    from: 'TFrom',
    to: patch.to ?? ADDRESS,
    type: patch.type ?? 'Transfer',
    value: patch.amount ?? '10500000',
  };
}

function invoice(patch: Partial<InvoiceEntity> = {}): InvoiceEntity {
  return {
    id: INVOICE_ID,
    provider: InvoiceProvider.USDT,
    network: UsdtNetwork.TRON,
    status: InvoiceStatus.PENDING,
    amount: 10.5,
    payAmount: 10.5,
    externalId: INVOICE_ID,
    ...patch,
  } as InvoiceEntity;
}

function header(init: RequestInit | undefined): Record<string, string> {
  if (!init?.headers || init.headers instanceof Headers || Array.isArray(init.headers)) {
    throw new Error('expected header object');
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(init.headers)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

describe('UsdtTronListener', () => {
  const env: Record<string, unknown> = {
    USDT_TRON_API_URL: 'https://tron.test',
    USDT_TRON_API_KEY: 'tron-test-key',
    USDT_TRON_CONFIRMATIONS: 19,
  };
  const config = { get: (key: string) => env[key] } as unknown as AppConfigService;
  const wallet = {
    addresses: { ton: 'UQ', ethereum: '0x', tron: ADDRESS },
  } as UsdtWalletService;

  let stored: { network: UsdtNetwork; cursor: string } | null;
  let rows: Map<string, InvoiceEntity>;
  let head: number;
  let transfers: Record<string, unknown>[];
  let pages: Page[] | null;
  let fail: 'none' | 'http' | 'rejected' | 'second';
  let trc20Calls: number;
  let queries: Trc20Query[];
  let warn: jest.SpiedFunction<Logger['warn']>;
  const markPaid = jest.fn((_provider: InvoiceProvider, externalId: string) => {
    const row = [...rows.values()].find((item) => item.externalId === externalId);
    if (!row || row.status !== InvoiceStatus.PENDING) return false;
    row.status = InvoiceStatus.PAID;
    return true;
  });
  const callbacks = { markPaid } as unknown as CallbacksService;

  const invoices = {
    findOneBy: (where: { id?: string }) => (where.id ? (rows.get(where.id) ?? null) : null),
    update: (criteria: { id: string; status?: InvoiceStatus }, patch: Partial<InvoiceEntity>) => {
      const row = rows.get(criteria.id);
      if (!row || (criteria.status && row.status !== criteria.status)) return { affected: 0 };
      Object.assign(row, patch);
      return { affected: 1 };
    },
    query: (_sql: string, params: unknown[]) => {
      const payAmount = params[2];
      const matches = [...rows.values()].filter((row) => {
        return (
          row.provider === params[0] &&
          row.network === params[1] &&
          row.payAmount?.toFixed(6) === payAmount
        );
      });
      matches.sort((left, right) => statusRank(left.status) - statusRank(right.status));
      return matches.slice(0, 1).map((row) => ({ id: row.id }));
    },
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

  const service = new UsdtTronListener(config, wallet, invoices, cursors, callbacks);

  beforeEach(() => {
    stored = { network: UsdtNetwork.TRON, cursor: '80' };
    rows = new Map([[INVOICE_ID, invoice()]]);
    head = 100;
    transfers = [];
    pages = null;
    fail = 'none';
    trc20Calls = 0;
    queries = [];
    env.USDT_TRON_API_URL = 'https://tron.test';
    env.USDT_TRON_API_KEY = 'tron-test-key';
    env.USDT_TRON_CONFIRMATIONS = 19;
    markPaid.mockClear();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(global, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      expect(header(init)['TRON-PRO-API-KEY']).toBe('tron-test-key');
      expect(url).not.toContain('tron-test-key');
      expect(url.startsWith('https://tron.test/')).toBe(true);
      if (fail === 'http') return Promise.resolve(new Response('nope', { status: 500 }));
      const parsed = new URL(url);
      if (parsed.pathname === '/wallet/getnowblock') {
        return Promise.resolve(Response.json(block(head)));
      }
      if (parsed.pathname === '/wallet/getblockbynum') {
        if (typeof init?.body !== 'string') throw new Error('missing block body');
        const body = JSON.parse(init.body) as { num?: number };
        return Promise.resolve(Response.json(block(body.num ?? 0)));
      }
      if (parsed.pathname.endsWith('/transactions/trc20')) {
        trc20Calls += 1;
        queries.push({
          min: parsed.searchParams.get('min_timestamp'),
          max: parsed.searchParams.get('max_timestamp'),
          fingerprint: parsed.searchParams.get('fingerprint'),
          contract: parsed.searchParams.get('contract_address'),
          onlyTo: parsed.searchParams.get('only_to'),
          onlyConfirmed: parsed.searchParams.get('only_confirmed'),
        });
        if (fail === 'second' && trc20Calls >= 2) {
          return Promise.resolve(new Response('nope', { status: 500 }));
        }
        if (fail === 'rejected') {
          return Promise.resolve(Response.json({ success: false, error: 'rate limit' }));
        }
        const page = pages?.[trc20Calls - 1] ?? { data: transfers };
        return Promise.resolve(
          Response.json({
            success: true,
            data: page.data,
            meta: { fingerprint: page.fingerprint, page_size: page.data.length },
          }),
        );
      }
      return Promise.resolve(new Response('nope', { status: 404 }));
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function warnings(): string {
    return warn.mock.calls.map((call) => call.map((part) => String(part)).join(' ')).join('\n');
  }

  it('starts the cursor at the current block and pays only after 19 confirmations', async () => {
    stored = null;
    head = 100;
    await service.onModuleInit();
    expect(stored).toEqual({ network: UsdtNetwork.TRON, cursor: '100' });
    expect(markPaid).not.toHaveBeenCalled();

    head = 118;
    transfers = [transfer({ block: 101, tx: TX })];
    await service.poll();
    expect(markPaid).not.toHaveBeenCalled();
    expect(stored).toEqual({ network: UsdtNetwork.TRON, cursor: '100' });

    head = 119;
    await service.poll();
    expect(markPaid).toHaveBeenCalledTimes(1);
    expect(markPaid).toHaveBeenCalledWith(InvoiceProvider.USDT, INVOICE_ID);
    expect(rows.get(INVOICE_ID)?.status).toBe(InvoiceStatus.PAID);
    expect(rows.get(INVOICE_ID)?.txHash).toBe(TX);
    expect(stored).toEqual({ network: UsdtNetwork.TRON, cursor: '101' });
    expect(queries.at(-1)).toMatchObject({
      min: String(blockMs(101)),
      max: String(blockMs(101)),
      contract: USDT_TRON_CONTRACT,
      onlyTo: 'true',
      onlyConfirmed: 'true',
    });
  });

  it('pays the exact pay amount and leaves the other invoice pending', async () => {
    rows.set(OTHER_ID, invoice({ id: OTHER_ID, externalId: OTHER_ID, payAmount: 10.500001 }));
    transfers = [
      transfer({ block: 81, amount: '1', tx: '11'.repeat(32) }),
      transfer({ block: 82, tx: TX }),
    ];

    await service.poll();

    expect(markPaid).toHaveBeenCalledTimes(1);
    expect(markPaid).toHaveBeenCalledWith(InvoiceProvider.USDT, INVOICE_ID);
    expect(rows.get(OTHER_ID)?.status).toBe(InvoiceStatus.PENDING);
    expect(warnings()).toContain('amount 1 matches no invoice');
    expect(stored?.cursor).toBe('82');
    expect(queries[0]).toMatchObject({ min: String(blockMs(81)), max: String(blockMs(82)) });
  });

  it('logs a foreign token and an outgoing transfer without paying', async () => {
    transfers = [
      transfer({ block: 81, contract: 'TOther', tx: '22'.repeat(32) }),
      transfer({ block: 82, to: 'TSomewhereElse', tx: '44'.repeat(32) }),
      transfer({ block: 82, type: 'Approval', tx: '55'.repeat(32) }),
    ];

    await service.poll();

    expect(markPaid).not.toHaveBeenCalled();
    expect(rows.get(INVOICE_ID)?.status).toBe(InvoiceStatus.PENDING);
    expect(warnings()).toContain('is not USDT');
    expect(warnings()).not.toContain('44'.repeat(32));
    expect(stored?.cursor).toBe('82');
  });

  it('ignores a transfer the node returned past the confirmed range', async () => {
    transfers = [transfer({ block: 83, tx: TX })];

    await service.poll();

    expect(markPaid).not.toHaveBeenCalled();
    expect(warnings()).toContain(
      `timestamp ${blockMs(83)} is outside ${blockMs(81)}..${blockMs(82)}`,
    );
    expect(stored?.cursor).toBe('82');
  });

  it('logs a transfer for a canceled invoice and does not mark it paid', async () => {
    rows.set(INVOICE_ID, invoice({ status: InvoiceStatus.CANCELED }));
    transfers = [transfer({ block: 82 })];

    await service.poll();

    expect(markPaid).not.toHaveBeenCalled();
    expect(rows.get(INVOICE_ID)?.status).toBe(InvoiceStatus.CANCELED);
    expect(rows.get(INVOICE_ID)?.txHash).toBeUndefined();
    expect(warnings()).toContain(`invoice ${INVOICE_ID} is canceled`);
  });

  it('does not pay the same transfer twice', async () => {
    transfers = [transfer({ block: 82, tx: TX })];
    await service.poll();
    expect(markPaid).toHaveBeenCalledTimes(1);

    stored = { network: UsdtNetwork.TRON, cursor: '80' };
    await service.poll();
    expect(markPaid).toHaveBeenCalledTimes(1);
    expect(rows.get(INVOICE_ID)?.status).toBe(InvoiceStatus.PAID);
  });

  it('follows the fingerprint before moving the cursor', async () => {
    pages = [{ data: [], fingerprint: 'next' }, { data: [transfer({ block: 82, tx: TX })] }];

    await service.poll();

    expect(markPaid).toHaveBeenCalledTimes(1);
    expect(queries.map((query) => query.fingerprint)).toEqual([null, 'next']);
    expect(stored?.cursor).toBe('82');
  });

  it('does not move the cursor when TronGrid fails', async () => {
    fail = 'http';
    await expect(service.poll()).rejects.toThrow('TRON HTTP 500');
    expect(stored?.cursor).toBe('80');
    expect(markPaid).not.toHaveBeenCalled();
  });

  it('does not move the cursor when TronGrid rejects the page', async () => {
    fail = 'rejected';
    await expect(service.poll()).rejects.toThrow('rate limit');
    expect(stored?.cursor).toBe('80');
    expect(markPaid).not.toHaveBeenCalled();
  });

  it('keeps a finished chunk when the next one fails', async () => {
    stored = { network: UsdtNetwork.TRON, cursor: '0' };
    env.USDT_TRON_CONFIRMATIONS = 1;
    head = 2001;
    fail = 'second';

    await expect(service.poll()).rejects.toThrow('TRON HTTP 500');
    expect(stored?.cursor).toBe('2000');
    expect(queries.map((query) => [query.min, query.max])).toEqual([
      [String(blockMs(1)), String(blockMs(2000))],
      [String(blockMs(2001)), String(blockMs(2001))],
    ]);
    expect(markPaid).not.toHaveBeenCalled();
  });

  it('stays off without an API key', async () => {
    env.USDT_TRON_API_KEY = undefined;
    await service.onModuleInit();
    await service.poll();
    expect(fetch).not.toHaveBeenCalled();
    expect(warnings()).toContain('API URL or key is missing');
  });

  it('does nothing when the TRON API is not configured', async () => {
    env.USDT_TRON_API_URL = undefined;
    env.USDT_TRON_API_KEY = undefined;
    await service.onModuleInit();
    await service.poll();
    expect(fetch).not.toHaveBeenCalled();
    expect(warnings()).not.toContain('API URL or key is missing');
  });
});

function block(number: number): Record<string, unknown> {
  return { block_header: { raw_data: { number, timestamp: blockMs(number) } } };
}

function statusRank(status: InvoiceStatus): number {
  if (status === InvoiceStatus.PENDING) return 0;
  if (status === InvoiceStatus.PAID) return 1;
  return 2;
}

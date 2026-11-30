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
import { USDT_ETHEREUM_CONTRACT } from './contracts';
import { UsdtEthereumListener } from './eth-listener.service';
import { addressToTopic, ETH_TRANSFER_TOPIC } from './eth-logs';
import type { UsdtWalletService } from './usdt-wallet.service';

const ADDRESS = '0x03A15a4bA10CD3fB3F897279A4C77f4cB20034D5';
const INVOICE_ID = '6f1c8c2a-3b4d-4e5f-8a6b-7c8d9e0f1a2b';
const OTHER_ID = '11111111-1111-4111-8111-111111111111';
const TX = '0x' + 'ab'.repeat(32);

function transfer(patch: {
  block?: number;
  amount?: bigint;
  contract?: string;
  to?: string;
  tx?: string;
  removed?: boolean;
}): Record<string, unknown> {
  const amount = patch.amount ?? 10_500_000n;
  return {
    address: patch.contract ?? USDT_ETHEREUM_CONTRACT,
    topics: [
      ETH_TRANSFER_TOPIC,
      addressToTopic('0x' + '11'.repeat(20)),
      addressToTopic(patch.to ?? ADDRESS),
    ],
    data: '0x' + amount.toString(16).padStart(64, '0'),
    blockNumber: '0x' + (patch.block ?? 89).toString(16),
    transactionHash: patch.tx ?? TX,
    logIndex: '0x0',
    removed: patch.removed ?? false,
  };
}

function invoice(patch: Partial<InvoiceEntity> = {}): InvoiceEntity {
  return {
    id: INVOICE_ID,
    provider: InvoiceProvider.USDT,
    network: UsdtNetwork.ETHEREUM,
    status: InvoiceStatus.PENDING,
    amount: 10.5,
    payAmount: 10.5,
    externalId: INVOICE_ID,
    ...patch,
  } as InvoiceEntity;
}

describe('UsdtEthereumListener', () => {
  const env: Record<string, unknown> = {
    USDT_ETH_RPC_URL: 'https://eth.test',
    USDT_ETH_CONFIRMATIONS: 12,
  };
  const config = { get: (key: string) => env[key] } as unknown as AppConfigService;
  const wallet = {
    addresses: { ton: 'UQ', ethereum: ADDRESS, tron: 'T' },
  } as UsdtWalletService;

  let stored: { network: UsdtNetwork; cursor: string } | null;
  let rows: Map<string, InvoiceEntity>;
  let head: number;
  let logs: Record<string, unknown>[];
  let fail: 'none' | 'http' | 'rpc' | 'second' | 'notok';
  let logCalls: number;
  let filters: { fromBlock?: string; toBlock?: string; address?: string; topics?: unknown[] }[];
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

  const service = new UsdtEthereumListener(config, wallet, invoices, cursors, callbacks);

  beforeEach(() => {
    stored = { network: UsdtNetwork.ETHEREUM, cursor: '80' };
    rows = new Map([[INVOICE_ID, invoice()]]);
    head = 100;
    logs = [];
    fail = 'none';
    logCalls = 0;
    filters = [];
    env.USDT_ETH_RPC_URL = 'https://eth.test';
    env.USDT_ETH_API_KEY = undefined;
    env.USDT_ETH_CONFIRMATIONS = 12;
    markPaid.mockClear();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(global, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://api.etherscan.io/')) return etherscanResponse(url, init);
      expect(url).toBe('https://eth.test');
      expect(init?.method).toBe('POST');
      const body = init?.body;
      if (typeof body !== 'string') throw new Error('missing rpc body');
      const message = JSON.parse(body) as {
        method?: string;
        params?: { fromBlock?: string; toBlock?: string; address?: string; topics?: unknown[] }[];
      };
      if (fail === 'http') return Promise.resolve(new Response('nope', { status: 500 }));
      if (message.method === 'eth_blockNumber') {
        return Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, result: hex(head) }));
      }
      if (message.method === 'eth_getLogs') {
        logCalls += 1;
        const filter = message.params?.[0] ?? {};
        filters.push(filter);
        if (fail === 'rpc') {
          return Promise.resolve(
            Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'range' } }),
          );
        }
        if (fail === 'second' && logCalls >= 2) {
          return Promise.resolve(new Response('nope', { status: 500 }));
        }
        return Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, result: logs }));
      }
      return Promise.resolve(
        Response.json({ jsonrpc: '2.0', id: 1, error: { message: 'unknown method' } }),
      );
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function warnings(): string {
    return warn.mock.calls.map((call) => call.map((part) => String(part)).join(' ')).join('\n');
  }

  function etherscanResponse(url: string, init: RequestInit | undefined): Promise<Response> {
    const parsed = new URL(url);
    expect(init?.method).toBe('GET');
    expect(parsed.searchParams.get('chainid')).toBe('1');
    expect(parsed.searchParams.get('apikey')).toBe('etherscan-key');
    const action = parsed.searchParams.get('action');
    if (fail === 'http') return Promise.resolve(new Response('nope', { status: 500 }));
    if (action === 'eth_blockNumber') {
      if (fail === 'notok') {
        return Promise.resolve(
          Response.json({ status: '0', message: 'NOTOK', result: 'Missing/Invalid API Key' }),
        );
      }
      return Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, result: hex(head) }));
    }
    if (action === 'getLogs') {
      logCalls += 1;
      filters.push({
        fromBlock: parsed.searchParams.get('fromBlock') ?? undefined,
        toBlock: parsed.searchParams.get('toBlock') ?? undefined,
        address: parsed.searchParams.get('address') ?? undefined,
      });
      expect(parsed.searchParams.get('topic0')).toBe(ETH_TRANSFER_TOPIC);
      expect(parsed.searchParams.get('topic0_2_opr')).toBe('and');
      expect(parsed.searchParams.get('topic2')).toBe(addressToTopic(ADDRESS));
      if (logs.length === 0) {
        return Promise.resolve(
          Response.json({ status: '0', message: 'No records found', result: [] }),
        );
      }
      return Promise.resolve(Response.json({ status: '1', message: 'OK', result: logs }));
    }
    return Promise.resolve(Response.json({ status: '0', message: 'NOTOK', result: 'unknown' }));
  }

  it('starts the cursor at the current block and pays only after 12 confirmations', async () => {
    stored = null;
    head = 100;
    logs = [transfer({ block: 100, tx: '0x' + '11'.repeat(32) })];
    await service.onModuleInit();
    expect(stored).toEqual({ network: UsdtNetwork.ETHEREUM, cursor: '100' });
    expect(markPaid).not.toHaveBeenCalled();

    head = 111;
    logs = [transfer({ block: 101, tx: TX })];
    await service.poll();
    expect(markPaid).not.toHaveBeenCalled();
    expect(stored).toEqual({ network: UsdtNetwork.ETHEREUM, cursor: '100' });

    head = 112;
    await service.poll();
    expect(markPaid).toHaveBeenCalledTimes(1);
    expect(markPaid).toHaveBeenCalledWith(InvoiceProvider.USDT, INVOICE_ID);
    expect(rows.get(INVOICE_ID)?.status).toBe(InvoiceStatus.PAID);
    expect(rows.get(INVOICE_ID)?.txHash).toBe(TX);
    expect(stored).toEqual({ network: UsdtNetwork.ETHEREUM, cursor: '101' });
    expect(filters.at(-1)).toMatchObject({
      fromBlock: hex(101),
      toBlock: hex(101),
      address: USDT_ETHEREUM_CONTRACT,
      topics: [ETH_TRANSFER_TOPIC, null, addressToTopic(ADDRESS)],
    });
  });

  it('pays the exact pay amount and leaves the other invoice pending', async () => {
    rows.set(OTHER_ID, invoice({ id: OTHER_ID, externalId: OTHER_ID, payAmount: 10.500001 }));
    logs = [
      transfer({ block: 88, amount: 1n, tx: '0x' + '11'.repeat(32) }),
      transfer({ block: 89, tx: TX }),
    ];

    await service.poll();

    expect(markPaid).toHaveBeenCalledTimes(1);
    expect(markPaid).toHaveBeenCalledWith(InvoiceProvider.USDT, INVOICE_ID);
    expect(rows.get(OTHER_ID)?.status).toBe(InvoiceStatus.PENDING);
    expect(warnings()).toContain('amount 1 matches no invoice');
    expect(stored?.cursor).toBe('89');
    expect(filters[0]).toMatchObject({ fromBlock: hex(81), toBlock: hex(89) });
  });

  it('logs a foreign token, a removed transfer and an outgoing one without paying', async () => {
    logs = [
      transfer({
        block: 87,
        contract: '0x' + '22'.repeat(20),
        tx: '0x' + '22'.repeat(32),
      }),
      transfer({ block: 88, removed: true, tx: '0x' + '33'.repeat(32) }),
      transfer({ block: 89, to: '0x' + '44'.repeat(20), tx: '0x' + '44'.repeat(32) }),
    ];

    await service.poll();

    expect(markPaid).not.toHaveBeenCalled();
    expect(rows.get(INVOICE_ID)?.status).toBe(InvoiceStatus.PENDING);
    expect(warnings()).toContain('is not USDT');
    expect(warnings()).toContain('was removed');
    expect(warnings()).not.toContain('44'.repeat(32));
    expect(stored?.cursor).toBe('89');
  });

  it('ignores a log the node returned past the confirmed range', async () => {
    logs = [transfer({ block: 90, tx: TX })];

    await service.poll();

    expect(markPaid).not.toHaveBeenCalled();
    expect(warnings()).toContain(`block 90 is outside 81..89`);
    expect(stored?.cursor).toBe('89');
  });

  it('logs a transfer for a canceled invoice and does not mark it paid', async () => {
    rows.set(INVOICE_ID, invoice({ status: InvoiceStatus.CANCELED }));
    logs = [transfer({ block: 89 })];

    await service.poll();

    expect(markPaid).not.toHaveBeenCalled();
    expect(rows.get(INVOICE_ID)?.status).toBe(InvoiceStatus.CANCELED);
    expect(rows.get(INVOICE_ID)?.txHash).toBeUndefined();
    expect(warnings()).toContain(`invoice ${INVOICE_ID} is canceled`);
  });

  it('does not pay the same transfer twice', async () => {
    logs = [transfer({ block: 89, tx: TX })];
    await service.poll();
    expect(markPaid).toHaveBeenCalledTimes(1);

    stored = { network: UsdtNetwork.ETHEREUM, cursor: '80' };
    await service.poll();
    expect(markPaid).toHaveBeenCalledTimes(1);
    expect(rows.get(INVOICE_ID)?.status).toBe(InvoiceStatus.PAID);
  });

  it('does not move the cursor when the RPC fails', async () => {
    fail = 'http';
    await expect(service.poll()).rejects.toThrow('Ethereum RPC HTTP 500');
    expect(stored?.cursor).toBe('80');
    expect(markPaid).not.toHaveBeenCalled();
  });

  it('does not move the cursor when eth_getLogs returns an error', async () => {
    fail = 'rpc';
    await expect(service.poll()).rejects.toThrow('Ethereum RPC eth_getLogs failed');
    expect(stored?.cursor).toBe('80');
    expect(markPaid).not.toHaveBeenCalled();
  });

  it('keeps a finished chunk when the next one fails', async () => {
    stored = { network: UsdtNetwork.ETHEREUM, cursor: '0' };
    env.USDT_ETH_CONFIRMATIONS = 1;
    head = 2001;
    fail = 'second';

    await expect(service.poll()).rejects.toThrow('Ethereum RPC HTTP 500');
    expect(stored?.cursor).toBe('2000');
    expect(filters.map((filter) => [filter.fromBlock, filter.toBlock])).toEqual([
      [hex(1), hex(2000)],
      [hex(2001), hex(2001)],
    ]);
    expect(markPaid).not.toHaveBeenCalled();
  });

  it('does nothing when the Ethereum RPC is not configured', async () => {
    env.USDT_ETH_RPC_URL = undefined;
    await service.poll();
    expect(fetch).not.toHaveBeenCalled();
    expect(markPaid).not.toHaveBeenCalled();
  });

  it('does not call Etherscan until an API key is set', async () => {
    env.USDT_ETH_RPC_URL = 'https://api.etherscan.io/v2/api';
    await service.onModuleInit();
    await service.poll();
    expect(fetch).not.toHaveBeenCalled();
    expect(warnings()).toContain('Etherscan API key is missing');
  });

  it('reads an empty Etherscan page in steps of 1000 blocks', async () => {
    env.USDT_ETH_RPC_URL = 'https://api.etherscan.io/v2/api';
    env.USDT_ETH_API_KEY = 'etherscan-key';
    env.USDT_ETH_CONFIRMATIONS = 1;
    stored = { network: UsdtNetwork.ETHEREUM, cursor: '0' };
    head = 1001;

    await service.poll();

    expect(markPaid).not.toHaveBeenCalled();
    expect(filters.map((filter) => [filter.fromBlock, filter.toBlock])).toEqual([
      ['1', '1000'],
      ['1001', '1001'],
    ]);
    expect(stored?.cursor).toBe('1001');
  });

  it('does not move the cursor when Etherscan refuses the key', async () => {
    env.USDT_ETH_RPC_URL = 'https://api.etherscan.io/v2/api';
    env.USDT_ETH_API_KEY = 'etherscan-key';
    env.USDT_ETH_CONFIRMATIONS = 1;
    stored = { network: UsdtNetwork.ETHEREUM, cursor: '0' };
    head = 10;
    fail = 'notok';

    await expect(service.poll()).rejects.toThrow('Missing/Invalid API Key');
    expect(stored?.cursor).toBe('0');
    expect(markPaid).not.toHaveBeenCalled();
  });
});

function statusRank(status: InvoiceStatus): number {
  if (status === InvoiceStatus.PENDING) return 0;
  if (status === InvoiceStatus.PAID) return 1;
  return 2;
}

function hex(value: number): string {
  return '0x' + value.toString(16);
}

import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Address } from '@ton/core';
import request from 'supertest';
import { type App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import {
  SIGNATURE_HEADER,
  signCallback,
  TIMESTAMP_HEADER,
} from '../src/modules/callbacks/callbacks.service';
import { addressToTopic, ETH_TRANSFER_TOPIC } from '../src/modules/usdt/eth-logs';
import { UsdtEthereumListener } from '../src/modules/usdt/eth-listener.service';
import { UsdtTonListener } from '../src/modules/usdt/ton-listener.service';
import { UsdtTronListener } from '../src/modules/usdt/tron-listener.service';
import { YookassaService } from '../src/modules/yookassa/yookassa.service';
import { setupApp } from '../src/setup-app';

const KEY_A = 'test-key-project-a-0001';
const KEY_B = 'test-key-project-b-0002';

type Received = { headers: IncomingHttpHeaders; body: string };

describe('Invoices (e2e)', () => {
  let app: INestApplication<App>;
  let callbackServer: Server;
  let callbackUrl: string;
  const returnUrl = 'https://example.com/thanks';
  const received: Received[] = [];
  const yookassaPayments = new Map<string, { status: string }>();
  const yookassaCaptures: string[] = [];
  const realFetch = global.fetch;

  beforeAll(async () => {
    // мок API YooKassa, остальные запросы (callback) идут по-настоящему
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      // Слушатели USDT стартуют вместе с приложением. Сеть в этом блоке не нужна.
      if (url.startsWith('https://eth.test')) {
        const body = init?.body;
        if (typeof body !== 'string') return new Response('{}', { status: 400 });
        const message = JSON.parse(body) as { id?: number; method?: string };
        const result = message.method === 'eth_blockNumber' ? '0x1' : [];
        return Response.json({ jsonrpc: '2.0', id: message.id ?? 1, result });
      }
      if (url.startsWith('https://tonapi.test/')) return Response.json({ events: [] });
      if (url.startsWith('https://tron.test')) return Response.json(tronBlock(1));
      if (!url.startsWith('https://api.yookassa.ru/')) return realFetch(input, init);

      const capture = url.match(/\/payments\/([^/]+)\/capture$/);
      if (capture && init?.method === 'POST') {
        const id = decodeURIComponent(capture[1]);
        const payment = yookassaPayments.get(id);
        if (!payment) return new Response('{}', { status: 404 });
        yookassaCaptures.push(id);
        payment.status = 'succeeded';
        return Response.json({ id, status: 'succeeded', paid: true });
      }

      if (init?.method === 'POST') {
        const body = JSON.parse(init.body as string) as { metadata: { invoiceId: string } };
        const id = `yk-${body.metadata.invoiceId}`;
        yookassaPayments.set(id, { status: 'pending' });
        return Response.json({
          id,
          status: 'pending',
          confirmation: { type: 'redirect', confirmation_url: `https://yoomoney.ru/pay/${id}` },
        });
      }
      const id = decodeURIComponent(url.split('/').pop()!);
      const payment = yookassaPayments.get(id);
      return payment ? Response.json({ id, ...payment }) : new Response('{}', { status: 404 });
    });

    callbackServer = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((r) => callbackServer.listen(0, '127.0.0.1', r));
    callbackUrl = `http://127.0.0.1:${(callbackServer.address() as AddressInfo).port}/cb`;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    setupApp(app);
    await app.init();
    await app.get(DataSource).query('TRUNCATE invoices');
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app.close();
    await new Promise((r) => callbackServer.close(r));
  });

  const api = () => request(app.getHttpServer());

  it('rejects requests without a valid api key', async () => {
    await api().post('/api/v1/invoices').send({}).expect(401);
    await api().post('/api/v1/invoices').set('x-api-key', 'wrong').send({}).expect(401);
  });

  it('validates the body', async () => {
    const res = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send({ provider: 'paypal', amount: 1.234, callbackUrl: 'nope' })
      .expect(400);
    expect(JSON.stringify(res.body.message)).toMatch(/provider|amount|callbackUrl/);
  });

  it('rejects fractional Stars before invoice creation', async () => {
    const res = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send({ provider: 'stars', amount: 25.5, callbackUrl })
      .expect(400);
    expect(res.body.message).toContain('amount must be a whole number of Stars');
  });

  it('requires returnUrl for yookassa', async () => {
    const res = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send({ provider: 'yookassa', amount: 10, callbackUrl })
      .expect(400);
    expect(JSON.stringify(res.body.message)).toMatch(/returnUrl/);
  });

  it('rejects unconfigured provider', async () => {
    await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send({ provider: 'wechat', amount: 10, callbackUrl })
      .expect(400);
  });

  it('requires network for usdt', async () => {
    const res = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send({ provider: 'usdt', amount: 10, callbackUrl })
      .expect(400);
    expect(JSON.stringify(res.body.message)).toMatch(/network/);
  });

  describe('idempotency by orderId', () => {
    const body = (patch: Record<string, unknown> = {}) => ({
      provider: 'yookassa',
      amount: 50,
      callbackUrl,
      returnUrl,
      orderId: 'order-1',
      ...patch,
    });
    const countPayments = () => yookassaPayments.size;

    it('returns the same invoice on repeat (200) without a second payment', async () => {
      const before = countPayments();
      const first = await api()
        .post('/api/v1/invoices')
        .set('x-api-key', KEY_A)
        .send(body())
        .expect(201);
      expect(first.body.orderId).toBe('order-1');

      const second = await api()
        .post('/api/v1/invoices')
        .set('x-api-key', KEY_A)
        .send(body())
        .expect(200);
      expect(second.body.id).toBe(first.body.id);
      expect(second.body.paymentUrl).toBe(first.body.paymentUrl);
      expect(countPayments()).toBe(before + 1);
    });

    it('rejects the same orderId with different amount (409)', async () => {
      await api()
        .post('/api/v1/invoices')
        .set('x-api-key', KEY_A)
        .send(body({ amount: 51 }))
        .expect(409);
    });

    it('scopes orderId per project', async () => {
      const res = await api()
        .post('/api/v1/invoices')
        .set('x-api-key', KEY_B)
        .send(body())
        .expect(201);
      expect(res.body.orderId).toBe('order-1');
    });

    it('creates exactly one invoice under concurrent requests', async () => {
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          api()
            .post('/api/v1/invoices')
            .set('x-api-key', KEY_A)
            .send(body({ orderId: 'order-concurrent' })),
        ),
      );
      const statuses = results.map((r) => r.status);
      expect(statuses.filter((s) => s === 201)).toHaveLength(1);
      expect(statuses.every((s) => [200, 201, 409].includes(s))).toBe(true);
      const ids = new Set(results.filter((r) => r.status < 300).map((r) => r.body.id as string));
      expect(ids.size).toBe(1);
    });
  });

  it('creates yookassa invoice, handles webhook and delivers signed callback', async () => {
    const created = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send({
        provider: 'yookassa',
        amount: 199.9,
        description: 'Test order',
        callbackUrl,
        returnUrl,
        metadata: { orderId: '42' },
      })
      .expect(201);

    const invoice = created.body as { id: string; paymentUrl: string };
    expect(created.body).toMatchObject({
      provider: 'yookassa',
      status: 'pending',
      amount: 199.9,
      currency: 'RUB',
      metadata: { orderId: '42' },
    });
    expect(invoice.paymentUrl).toContain('https://yoomoney.ru/pay/');

    // чужой проект инвойс не видит
    await api().get(`/api/v1/invoices/${invoice.id}`).set('x-api-key', KEY_B).expect(404);

    // поддельный вебхук (у YooKassa платёж ещё pending) ничего не меняет
    const paymentId = `yk-${invoice.id}`;
    await api()
      .post('/api/v1/yookassa/webhook')
      .send({ event: 'payment.succeeded', object: { id: paymentId, status: 'succeeded' } })
      .expect(200);
    let got = await api().get(`/api/v1/invoices/${invoice.id}`).set('x-api-key', KEY_A);
    expect(got.body.status).toBe('pending');

    // настоящая оплата
    yookassaPayments.set(paymentId, { status: 'succeeded' });
    await api()
      .post('/api/v1/yookassa/webhook')
      .send({ event: 'payment.succeeded', object: { id: paymentId, status: 'succeeded' } })
      .expect(200);
    // повтор вебхука — идемпотентно
    await api()
      .post('/api/v1/yookassa/webhook')
      .send({ event: 'payment.succeeded', object: { id: paymentId, status: 'succeeded' } })
      .expect(200);

    await waitFor(() => received.length > 0);
    expect(received).toHaveLength(1);
    const cb = received[0];
    const ts = cb.headers[TIMESTAMP_HEADER] as string;
    expect(cb.headers[SIGNATURE_HEADER]).toBe(signCallback(KEY_A, ts, cb.body));
    expect(JSON.parse(cb.body)).toMatchObject({
      event: 'invoice.paid',
      invoice: { id: invoice.id, status: 'paid', metadata: { orderId: '42' } },
    });

    got = await api().get(`/api/v1/invoices/${invoice.id}`).set('x-api-key', KEY_A).expect(200);
    expect(got.body.status).toBe('paid');
    expect(got.body.paidAt).toBeTruthy();
  });

  it('marks a yookassa invoice paid from the provider status without a webhook', async () => {
    const created = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send({ provider: 'yookassa', amount: 10, callbackUrl, returnUrl })
      .expect(201);
    const invoice = created.body as { id: string };
    yookassaPayments.set(`yk-${invoice.id}`, { status: 'succeeded' });

    await app.get(YookassaService).reconcilePending();

    const [row] = await app
      .get(DataSource)
      .query<{ status: string }[]>('SELECT status FROM invoices WHERE id = $1', [invoice.id]);
    expect(row.status).toBe('paid');

    await waitFor(() => received.some((item) => item.body.includes(invoice.id)));
    const cb = received.find((item) => item.body.includes(invoice.id))!;
    expect(JSON.parse(cb.body)).toMatchObject({
      event: 'invoice.paid',
      invoice: { id: invoice.id, status: 'paid' },
    });
  });

  it('captures a waiting_for_capture payment and marks the invoice paid', async () => {
    const created = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send({ provider: 'yookassa', amount: 20, callbackUrl, returnUrl })
      .expect(201);
    const invoice = created.body as { id: string };
    const paymentId = `yk-${invoice.id}`;
    yookassaPayments.set(paymentId, { status: 'waiting_for_capture' });

    await api()
      .post('/api/v1/yookassa/webhook')
      .send({ event: 'payment.waiting_for_capture', object: { id: paymentId } })
      .expect(200);

    expect(yookassaCaptures).toContain(paymentId);
    const got = await api()
      .get(`/api/v1/invoices/${invoice.id}`)
      .set('x-api-key', KEY_A)
      .expect(200);
    expect(got.body.status).toBe('paid');
  });

  it('refreshes a pending yookassa invoice on GET', async () => {
    const created = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send({ provider: 'yookassa', amount: 30, callbackUrl, returnUrl })
      .expect(201);
    const invoice = created.body as { id: string };
    yookassaPayments.set(`yk-${invoice.id}`, { status: 'succeeded' });

    const got = await api()
      .get(`/api/v1/invoices/${invoice.id}`)
      .set('x-api-key', KEY_A)
      .expect(200);
    expect(got.body.status).toBe('paid');
    expect(got.body.paidAt).toBeTruthy();
  });
});

describe('USDT invoices (e2e)', () => {
  let app: INestApplication<App>;
  let callbackServer: Server;
  let callbackUrl: string;
  const received: Received[] = [];
  const tonEvents: unknown[] = [];
  const ethLogs: unknown[] = [];
  const tronTransfers: unknown[] = [];
  let ethBlock = 100;
  let tronHead = 1;
  const realFetch = global.fetch;

  const ton = 'UQCSm8yuftis-hKRkt4cMeevPx37C0kGeAOAL65zIl54SFj3';
  const ethereum = '0x03A15a4bA10CD3fB3F897279A4C77f4cB20034D5';
  const tron = 'TUzoqY6MeeBBx1gkVSSC459NAZMU6cNryp';
  const jetton = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';
  const usdtEth = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
  const tonRaw = Address.parse(ton).toRawString();
  const jettonRaw = Address.parse(jetton).toRawString();

  beforeAll(async () => {
    jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('https://eth.test')) return ethRpc(init);
      if (url.startsWith('https://tron.test')) return tronRpc(url, init);
      if (!url.startsWith('https://tonapi.test/')) return realFetch(input, init);
      if (new URL(url).searchParams.get('sort_order') === 'desc') {
        return Response.json({ events: [], next_from: 0 });
      }
      return Response.json({ events: tonEvents, next_from: 0 });
    });

    callbackServer = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((r) => callbackServer.listen(0, '127.0.0.1', r));
    callbackUrl = `http://127.0.0.1:${(callbackServer.address() as AddressInfo).port}/cb`;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    setupApp(app);
    await app.init();
    await app.get(DataSource).query('TRUNCATE invoices');
  }, 60_000);

  afterAll(async () => {
    await app.close();
    jest.restoreAllMocks();
    await new Promise((r) => callbackServer.close(r));
  });

  beforeEach(() => {
    tonEvents.length = 0;
    ethLogs.length = 0;
    tronTransfers.length = 0;
    ethBlock = 100;
    tronHead = 1;
    received.length = 0;
  });

  function ethRpc(init: RequestInit | undefined): Response {
    const body = init?.body;
    if (typeof body !== 'string') return new Response('{}', { status: 400 });
    const message = JSON.parse(body) as { id?: number; method?: string };
    if (message.method === 'eth_blockNumber') {
      return Response.json({
        jsonrpc: '2.0',
        id: message.id ?? 1,
        result: '0x' + ethBlock.toString(16),
      });
    }
    if (message.method === 'eth_getLogs') {
      return Response.json({ jsonrpc: '2.0', id: message.id ?? 1, result: ethLogs });
    }
    return Response.json({
      jsonrpc: '2.0',
      id: message.id ?? 1,
      error: { code: -32601, message: 'unknown method' },
    });
  }

  function tronRpc(url: string, init: RequestInit | undefined): Response {
    const parsed = new URL(url);
    if (parsed.pathname === '/wallet/getnowblock') return Response.json(tronBlock(tronHead));
    if (parsed.pathname === '/wallet/getblockbynum') {
      const raw = init?.body;
      if (typeof raw !== 'string') return new Response('{}', { status: 400 });
      const body = JSON.parse(raw) as { num?: number };
      if (typeof body.num !== 'number') return new Response('{}', { status: 400 });
      return Response.json(tronBlock(body.num));
    }
    if (parsed.pathname.endsWith('/transactions/trc20')) {
      return Response.json({
        success: true,
        data: tronTransfers,
        meta: { page_size: tronTransfers.length },
      });
    }
    return new Response('{}', { status: 404 });
  }

  const api = () => request(app.getHttpServer());
  const body = (patch: Record<string, unknown> = {}) => ({
    provider: 'usdt',
    network: 'ton',
    amount: 10.5,
    callbackUrl,
    ...patch,
  });

  it('creates a TON invoice and tells two orders apart by the comment', async () => {
    const before = Date.now();
    const first = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send(body({ orderId: 'ton-1' }))
      .expect(201);
    const second = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send(body({ orderId: 'ton-2' }))
      .expect(201);

    expect(first.body).toMatchObject({
      provider: 'usdt',
      network: 'ton',
      status: 'pending',
      amount: 10.5,
      payAmount: 10.5,
      currency: 'USDT',
      payAddress: ton,
      memo: first.body.id,
    });
    expect(first.body.paymentUrl).toBe(
      `ton://transfer/${ton}?jetton=${jetton}&amount=10500000&text=${first.body.id}`,
    );
    expect(second.body.paymentUrl).toContain(`text=${second.body.id}`);
    expect(second.body.memo).not.toBe(first.body.memo);
    expect(new Date(first.body.expiresAt as string).getTime()).toBeGreaterThan(before + 86_000_000);

    const [row] = await app
      .get(DataSource)
      .query<{ external_id: string }[]>('SELECT external_id FROM invoices WHERE id = $1', [
        first.body.id,
      ]);
    expect(row.external_id).toBe(first.body.id);
  });

  it('returns the same TON invoice and rejects another network for the same orderId', async () => {
    const again = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send(body({ orderId: 'ton-1' }))
      .expect(200);
    expect(again.body.network).toBe('ton');

    await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send(body({ orderId: 'ton-1', network: 'ethereum' }))
      .expect(409);
  });

  it('gives a second Ethereum invoice of 10.50 another pay amount', async () => {
    const first = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send(body({ network: 'ethereum', orderId: 'eth-1' }))
      .expect(201);
    const second = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send(body({ network: 'ethereum', orderId: 'eth-2' }))
      .expect(201);

    expect(first.body.paymentUrl).toBe(
      `ethereum:${usdtEth}@1/transfer?address=${ethereum}&uint256=10500000`,
    );
    expect(first.body.payAmount).toBe(10.5);
    expect(first.body.memo).toBeNull();
    expect(second.body.paymentUrl).toBe(
      `ethereum:${usdtEth}@1/transfer?address=${ethereum}&uint256=10500001`,
    );

    const [row] = await app
      .get(DataSource)
      .query<{ pay_amount: string }[]>(
        'SELECT pay_amount::text AS pay_amount FROM invoices WHERE id = $1',
        [second.body.id],
      );
    expect(row.pay_amount).toBe('10.500001');
  });

  it('puts the USDT contract and pay amount into the TRON payment url', async () => {
    const created = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send(body({ network: 'tron', orderId: 'tron-1' }))
      .expect(201);
    expect(created.body.paymentUrl).toBe(
      `https://link.trustwallet.com/send?asset=c195_tTR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t&address=${tron}&amount=10.500000`,
    );
    expect(created.body.payAddress).toBe(tron);
    expect(created.body.payAmount).toBe(10.5);
    expect(created.body.memo).toBeNull();
  });

  it('marks a TON invoice paid from a TonAPI jetton transfer and delivers invoice.paid', async () => {
    const created = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send(body({ orderId: 'ton-paid' }))
      .expect(201);
    const id = created.body.id as string;
    const txHash = 'cd'.repeat(32);

    await app.get(DataSource).query(
      `INSERT INTO usdt_cursors (network, cursor) VALUES ('ton', '0')
       ON CONFLICT (network) DO UPDATE SET cursor = '0'`,
    );
    tonEvents.push({
      event_id: txHash,
      lt: 1000,
      in_progress: false,
      actions: [
        {
          type: 'JettonTransfer',
          status: 'ok',
          JettonTransfer: {
            amount: '10500000',
            comment: id,
            recipient: { address: `0:${tonRaw.slice(2).toUpperCase()}` },
            jetton: { address: `0:${jettonRaw.slice(2).toUpperCase()}` },
          },
        },
      ],
    });

    const got = await api().get(`/api/v1/invoices/${id}`).set('x-api-key', KEY_A).expect(200);
    expect(got.body.status).toBe('paid');
    expect(got.body.paidAt).toBeTruthy();

    await waitFor(() => received.some((item) => item.body.includes(id)));
    const callbacks = received.filter((item) => item.body.includes(id));
    expect(callbacks).toHaveLength(1);
    expect(JSON.parse(callbacks[0].body)).toMatchObject({
      event: 'invoice.paid',
      invoice: { id, status: 'paid', network: 'ton' },
    });

    await app.get(UsdtTonListener).poll();
    expect(received.filter((item) => item.body.includes(id))).toHaveLength(1);

    const [row] = await app
      .get(DataSource)
      .query<{ status: string; tx_hash: string }[]>(
        'SELECT status, tx_hash FROM invoices WHERE id = $1',
        [id],
      );
    expect(row.status).toBe('paid');
    expect(row.tx_hash).toBe(txHash);

    const [cursor] = await app
      .get(DataSource)
      .query<{ cursor: string }[]>(`SELECT cursor FROM usdt_cursors WHERE network = 'ton'`);
    expect(cursor.cursor).toBe('1000');
  });

  it('marks an Ethereum invoice paid only for a confirmed transfer of the exact pay amount', async () => {
    const paid = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send(body({ network: 'ethereum', orderId: 'eth-paid', amount: 20 }))
      .expect(201);
    const other = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send(body({ network: 'ethereum', orderId: 'eth-other', amount: 30 }))
      .expect(201);
    const paidId = paid.body.id as string;
    const otherId = other.body.id as string;
    const payTx = '0x' + 'ab'.repeat(32);

    await app.get(DataSource).query(
      `INSERT INTO usdt_cursors (network, cursor) VALUES ('ethereum', '100')
       ON CONFLICT (network) DO UPDATE SET cursor = '100'`,
    );
    ethLogs.push(
      ethTransfer({ block: 101, amount: uint256Of(paid.body.paymentUrl as string), tx: payTx }),
      ethTransfer({
        block: 101,
        amount: uint256Of(other.body.paymentUrl as string),
        tx: '0x' + 'cd'.repeat(32),
        contract: '0x' + '22'.repeat(20),
      }),
      ethTransfer({ block: 101, amount: 4_000_000n, tx: '0x' + 'ef'.repeat(32) }),
      ethTransfer({
        block: 102,
        amount: uint256Of(other.body.paymentUrl as string),
        tx: '0x' + '44'.repeat(32),
      }),
    );
    ethBlock = 112;

    await app.get(UsdtEthereumListener).poll();

    const got = await api().get(`/api/v1/invoices/${paidId}`).set('x-api-key', KEY_A).expect(200);
    expect(got.body.status).toBe('paid');
    expect(got.body.paidAt).toBeTruthy();

    const still = await api()
      .get(`/api/v1/invoices/${otherId}`)
      .set('x-api-key', KEY_A)
      .expect(200);
    expect(still.body.status).toBe('pending');

    await waitFor(() => received.some((item) => item.body.includes(paidId)));
    const callbacks = received.filter((item) => item.body.includes(paidId));
    expect(callbacks).toHaveLength(1);
    expect(JSON.parse(callbacks[0].body)).toMatchObject({
      event: 'invoice.paid',
      invoice: { id: paidId, status: 'paid', network: 'ethereum' },
    });
    expect(received.some((item) => item.body.includes(otherId))).toBe(false);

    await app.get(UsdtEthereumListener).poll();
    expect(received.filter((item) => item.body.includes(paidId))).toHaveLength(1);

    const [row] = await app
      .get(DataSource)
      .query<{ status: string; tx_hash: string }[]>(
        'SELECT status, tx_hash FROM invoices WHERE id = $1',
        [paidId],
      );
    expect(row.status).toBe('paid');
    expect(row.tx_hash).toBe(payTx);

    const [untouched] = await app
      .get(DataSource)
      .query<{ status: string; tx_hash: string | null }[]>(
        'SELECT status, tx_hash FROM invoices WHERE id = $1',
        [otherId],
      );
    expect(untouched.status).toBe('pending');
    expect(untouched.tx_hash).toBeNull();

    const [cursor] = await app
      .get(DataSource)
      .query<{ cursor: string }[]>(`SELECT cursor FROM usdt_cursors WHERE network = 'ethereum'`);
    expect(cursor.cursor).toBe('101');
  });

  it('marks a TRON invoice paid only for a confirmed transfer of the exact pay amount', async () => {
    const paid = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send(body({ network: 'tron', orderId: 'tron-paid', amount: 20 }))
      .expect(201);
    const other = await api()
      .post('/api/v1/invoices')
      .set('x-api-key', KEY_A)
      .send(body({ network: 'tron', orderId: 'tron-other', amount: 30 }))
      .expect(201);
    const paidId = paid.body.id as string;
    const otherId = other.body.id as string;
    const payTx = 'ab'.repeat(32);

    await app.get(DataSource).query(
      `INSERT INTO usdt_cursors (network, cursor) VALUES ('tron', '100')
       ON CONFLICT (network) DO UPDATE SET cursor = '100'`,
    );
    // 19 подтверждений: голова 119 закрывает блок 101, блок 102 ещё рано.
    tronHead = 119;
    tronTransfers.push(
      tronTransfer({ block: 101, amount: '20000000', tx: payTx }),
      tronTransfer({
        block: 101,
        amount: '30000000',
        tx: 'cd'.repeat(32),
        contract: 'TOtherToken',
      }),
      tronTransfer({ block: 101, amount: '4000000', tx: 'ef'.repeat(32) }),
      tronTransfer({ block: 102, amount: '30000000', tx: '44'.repeat(32) }),
    );

    await app.get(UsdtTronListener).poll();

    const got = await api().get(`/api/v1/invoices/${paidId}`).set('x-api-key', KEY_A).expect(200);
    expect(got.body.status).toBe('paid');
    expect(got.body.paidAt).toBeTruthy();

    const still = await api()
      .get(`/api/v1/invoices/${otherId}`)
      .set('x-api-key', KEY_A)
      .expect(200);
    expect(still.body.status).toBe('pending');

    await waitFor(() => received.some((item) => item.body.includes(paidId)));
    const callbacks = received.filter((item) => item.body.includes(paidId));
    expect(callbacks).toHaveLength(1);
    expect(JSON.parse(callbacks[0].body)).toMatchObject({
      event: 'invoice.paid',
      invoice: { id: paidId, status: 'paid', network: 'tron' },
    });
    expect(received.some((item) => item.body.includes(otherId))).toBe(false);

    await app.get(UsdtTronListener).poll();
    expect(received.filter((item) => item.body.includes(paidId))).toHaveLength(1);

    const [row] = await app
      .get(DataSource)
      .query<{ status: string; tx_hash: string }[]>(
        'SELECT status, tx_hash FROM invoices WHERE id = $1',
        [paidId],
      );
    expect(row.status).toBe('paid');
    expect(row.tx_hash).toBe(payTx);

    const [untouched] = await app
      .get(DataSource)
      .query<{ status: string; tx_hash: string | null }[]>(
        'SELECT status, tx_hash FROM invoices WHERE id = $1',
        [otherId],
      );
    expect(untouched.status).toBe('pending');
    expect(untouched.tx_hash).toBeNull();

    const [cursor] = await app
      .get(DataSource)
      .query<{ cursor: string }[]>(`SELECT cursor FROM usdt_cursors WHERE network = 'tron'`);
    expect(cursor.cursor).toBe('101');
  });
});

function uint256Of(paymentUrl: string): bigint {
  const match = /uint256=(\d+)/.exec(paymentUrl);
  if (!match) throw new Error('payment url has no uint256');
  return BigInt(match[1]);
}

function tronBlock(number: number): Record<string, unknown> {
  return { block_header: { raw_data: { number, timestamp: number * 3000 } } };
}

function tronTransfer(patch: {
  block: number;
  amount: string;
  tx: string;
  contract?: string;
}): Record<string, unknown> {
  return {
    transaction_id: patch.tx,
    token_info: {
      symbol: 'USDT',
      address: patch.contract ?? 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
      decimals: 6,
      name: 'Tether USD',
    },
    block_timestamp: patch.block * 3000,
    from: 'TFromAddress',
    to: 'TUzoqY6MeeBBx1gkVSSC459NAZMU6cNryp',
    type: 'Transfer',
    value: patch.amount,
  };
}

function ethTransfer(patch: {
  block: number;
  amount: bigint;
  tx: string;
  contract?: string;
}): Record<string, unknown> {
  const ethereum = '0x03A15a4bA10CD3fB3F897279A4C77f4cB20034D5';
  return {
    address: patch.contract ?? '0xdAC17F958D2ee523a2206206994597C13D831ec7',
    topics: [ETH_TRANSFER_TOPIC, addressToTopic('0x' + '11'.repeat(20)), addressToTopic(ethereum)],
    data: '0x' + patch.amount.toString(16).padStart(64, '0'),
    blockNumber: '0x' + patch.block.toString(16),
    transactionHash: patch.tx,
    logIndex: '0x0',
    removed: false,
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 50));
  }
}

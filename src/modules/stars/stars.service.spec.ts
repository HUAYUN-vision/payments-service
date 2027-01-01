import type { Repository } from 'typeorm';
import type { AppConfigService } from '../../config/app-config.service';
import type { CallbacksService } from '../callbacks/callbacks.service';
import { type InvoiceEntity, InvoiceProvider } from '../database/entities/invoice.entity';
import { StarsService } from './stars.service';

describe('StarsService', () => {
  const markPaid = jest.fn();
  const invoices = {
    findOneBy: jest.fn().mockResolvedValue({ amount: 25, status: 'pending' }),
    findOneByOrFail: jest.fn().mockResolvedValue({ telegramChargeId: 'original' }),
  };
  const payment = { invoice_payload: 'invoice', total_amount: 25, currency: 'XTR' };
  const reply = (result: unknown) => Response.json({ ok: true, result });
  function setup() {
    return new StarsService(
      { get: () => 'test' } as unknown as AppConfigService,
      invoices as unknown as Repository<InvoiceEntity>,
      { markPaid } as unknown as CallbacksService,
    );
  }
  afterEach(() => {
    jest.restoreAllMocks();
    markPaid.mockReset();
  });

  it('creates a link in whole Stars', async () => {
    const fetch = jest.spyOn(global, 'fetch').mockResolvedValue(reply('https://t.me/$test'));
    const service = setup();
    const params = { invoiceId: 'invoice', amount: 25, description: 'Order' };
    await expect(service.createPayment({ ...params, amount: 2.5 })).rejects.toThrow();
    await expect(service.createPayment(params)).resolves.toEqual({
      externalId: 'invoice',
      paymentUrl: 'https://t.me/$test',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0][1]?.body as string)).toMatchObject({
      currency: 'XTR',
      payload: 'invoice',
      prices: [{ label: 'Заказ', amount: 25 }],
    });
  });

  it.each([
    [25, true],
    [24, false],
  ])('checks checkout amount %i', async (amount, ok) => {
    const fetch = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        reply([
          { update_id: 1, pre_checkout_query: { ...payment, id: 'query', total_amount: amount } },
        ]),
      )
      .mockResolvedValueOnce(reply(true));
    await setup().poll();
    expect(JSON.parse(fetch.mock.calls[1][1]?.body as string)).toMatchObject({
      ok,
      pre_checkout_query_id: 'query',
    });
    expect(markPaid).not.toHaveBeenCalled();
  });

  it.each([
    [true, 'original', false],
    [false, 'original', false],
    [false, 'second', true],
  ])('settles or refunds each receipt once (%s, %s)', async (settled, charge, refund) => {
    markPaid.mockResolvedValue(settled);
    const fetch = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        reply([
          {
            update_id: 1,
            message: {
              from: { id: 123 },
              successful_payment: { ...payment, telegram_payment_charge_id: charge },
            },
          },
        ]),
      )
      .mockResolvedValueOnce(reply(true));
    await setup().poll();
    expect(markPaid).toHaveBeenCalledWith(InvoiceProvider.STARS, 'invoice', charge);
    expect(fetch).toHaveBeenCalledTimes(refund ? 2 : 1);
    if (refund)
      expect(fetch.mock.calls[1][0]).toEqual(expect.stringContaining('/refundStarPayment'));
  });
});

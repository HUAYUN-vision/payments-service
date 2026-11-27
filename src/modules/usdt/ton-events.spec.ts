import { Address } from '@ton/core';
import { USDT_TON_MASTER } from './contracts';
import { headCursor, parseTonEvents, sameTonAddress } from './ton-events';

const WALLET = 'UQCSm8yuftis-hKRkt4cMeevPx37C0kGeAOAL65zIl54SFj3';

describe('TON event parsing', () => {
  it('treats friendly and raw forms as the same address', () => {
    const raw = Address.parse(USDT_TON_MASTER).toRawString();
    const upper = `0:${raw.slice(2).toUpperCase()}`;
    expect(sameTonAddress(USDT_TON_MASTER, upper)).toBe(true);
    expect(sameTonAddress(USDT_TON_MASTER, WALLET)).toBe(false);
    expect(sameTonAddress('not-an-address', 'not-an-address')).toBe(true);
  });

  it('reads a successful jetton transfer', () => {
    const page = parseTonEvents(
      {
        events: [
          {
            event_id: 'abc',
            lt: 15,
            in_progress: false,
            actions: [
              {
                type: 'JettonTransfer',
                status: 'ok',
                JettonTransfer: {
                  amount: '10500000',
                  comment: '  invoice-1  ',
                  recipient: { address: '0:AA' },
                  jetton: { address: '0:BB' },
                },
              },
            ],
          },
        ],
      },
      0n,
    );

    expect(page.transfers).toEqual([
      {
        lt: 15n,
        txHash: 'abc',
        jettonMaster: '0:BB',
        comment: 'invoice-1',
        amount: 10_500_000n,
        recipient: '0:AA',
        success: true,
      },
    ]);
    expect(page.nextCursor).toBe(15n);
    expect(page.incomplete).toBe(false);
    expect(page.eventCount).toBe(1);
  });

  it('stops the cursor before an in-progress event and skips already seen lt', () => {
    const page = parseTonEvents(
      {
        events: [
          { event_id: 'old', lt: '5', in_progress: false, actions: [] },
          {
            event_id: 'done',
            lt: 6,
            in_progress: false,
            actions: [
              {
                type: 'JettonTransfer',
                status: 'failed',
                JettonTransfer: { amount: '1', jetton: { address: '0:BB' } },
              },
            ],
          },
          {
            event_id: 'open',
            lt: 8,
            in_progress: true,
            actions: [
              {
                type: 'JettonTransfer',
                status: 'ok',
                JettonTransfer: { amount: '2', comment: 'later' },
              },
            ],
          },
        ],
      },
      5n,
    );

    expect(page.transfers).toEqual([
      {
        lt: 6n,
        txHash: 'done',
        jettonMaster: '0:BB',
        comment: null,
        amount: 1n,
        recipient: null,
        success: false,
      },
    ]);
    expect(page.nextCursor).toBe(6n);
    expect(page.incomplete).toBe(true);
    expect(page.eventCount).toBe(3);
  });

  it('does not treat a flawed transfer as a successful payment', () => {
    const page = parseTonEvents(
      {
        events: [
          {
            event_id: 'flawed',
            lt: 3,
            in_progress: false,
            actions: [
              {
                type: 'FlawedJettonTransfer',
                status: 'ok',
                FlawedJettonTransfer: {
                  received_amount: '10500000',
                  comment: 'invoice-1',
                  jetton: { address: '0:BB' },
                },
              },
            ],
          },
        ],
      },
      0n,
    );

    expect(page.transfers[0]).toMatchObject({ success: false, amount: 10_500_000n });
  });

  it('puts the cursor on the latest finished event and leaves an open head for the next poll', () => {
    expect(headCursor({ events: [] })).toBe('0');
    expect(
      headCursor({
        events: [
          { event_id: 'a', lt: 10, in_progress: false, actions: [] },
          { event_id: 'b', lt: 40, in_progress: false, actions: [] },
        ],
      }),
    ).toBe('40');
    expect(
      headCursor({
        events: [{ event_id: 'open', lt: 40, in_progress: true, actions: [] }],
      }),
    ).toBe('39');
  });

  it('rejects a page that cannot be read without skipping it', () => {
    expect(() => parseTonEvents(null, 0n)).toThrow(/events/);
    expect(() =>
      parseTonEvents(
        { events: [{ event_id: 'x', lt: Number.MAX_VALUE, in_progress: false, actions: [] }] },
        0n,
      ),
    ).toThrow(/lt/);
  });
});

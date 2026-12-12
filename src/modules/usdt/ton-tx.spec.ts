import { Address, beginCell, Cell, type Transaction } from '@ton/core';
import { USDT_TON_MASTER } from './contracts';
import { parseOwnerTransaction, TONCENTER_PAGE, transactionsAfter } from './ton-tx';

const OWNER = Address.parse('UQCSm8yuftis-hKRkt4cMeevPx37C0kGeAOAL65zIl54SFj3');
const JETTON = new Address(0, Buffer.alloc(32, 7));
const OTHER = new Address(0, Buffer.alloc(32, 9));
const SENDER = new Address(0, Buffer.alloc(32, 3));
const STARS = 'te6cckEBAQEAKAAATAAAAAAxMDAgVGVsZWdyYW0gU3RhcnMgCgpSZWYjaXdIc1F4bVBqc1L+xw==';

function notification(amount: bigint, comment: Cell | null, inline = false): Cell {
  const body = beginCell()
    .storeUint(0x7362d09c, 32)
    .storeUint(0, 64)
    .storeCoins(amount)
    .storeAddress(SENDER);
  if (inline && comment) {
    body.storeBit(false).storeSlice(comment.beginParse());
  } else if (comment) {
    body.storeBit(true).storeRef(comment);
  } else {
    body.storeBit(false);
  }
  return body.endCell();
}

function text(comment: string): Cell {
  return beginCell().storeUint(0, 32).storeStringTail(comment).endCell();
}

function tx(opts: {
  lt: bigint;
  src?: Address;
  body?: Cell | null;
  aborted?: boolean;
  bounced?: boolean;
}): Transaction {
  const hash = Buffer.alloc(32);
  hash.writeBigUInt64BE(opts.lt);
  const src = opts.src ?? JETTON;
  return {
    lt: opts.lt,
    hash: () => hash,
    inMessage:
      opts.body === null
        ? undefined
        : {
            info: {
              type: 'internal',
              ihrDisabled: true,
              bounce: true,
              bounced: opts.bounced ?? false,
              src,
              dest: OWNER,
              value: { coins: 0n },
              ihrFee: 0n,
              forwardFee: 0n,
              createdLt: 0n,
              createdAt: 0,
            },
            body: opts.body ?? beginCell().storeUint(0, 32).storeStringTail('native').endCell(),
          },
    description: {
      type: 'generic',
      aborted: opts.aborted ?? false,
      creditFirst: true,
      computePhase: { type: 'vm', success: !opts.aborted },
      actionPhase: { success: !opts.aborted },
      destroyed: false,
    },
  } as Transaction;
}

describe('TON transaction parser', () => {
  it('reads a USDT notification with the comment in a ref or inline', () => {
    const hashed = tx({
      lt: 41n,
      body: notification(10_500_000n, text('  invoice-1  ')),
    });
    expect(parseOwnerTransaction(hashed, JETTON)).toEqual({
      lt: 41n,
      txHash: hashed.hash().toString('hex'),
      jettonMaster: USDT_TON_MASTER,
      comment: 'invoice-1',
      amount: 10_500_000n,
      recipient: OWNER.toString(),
      success: true,
    });

    const inline = tx({
      lt: 42n,
      body: notification(1n, text('inline'), true),
    });
    expect(parseOwnerTransaction(inline, JETTON)?.comment).toBe('inline');
  });

  it('reads a text comment from a real forward payload', () => {
    const parsed = parseOwnerTransaction(
      tx({ lt: 7n, body: notification(1n, Cell.fromBase64(STARS)) }),
      JETTON,
    );
    expect(parsed?.comment).toBe('100 Telegram Stars \n\nRef#iwHsQxmPj');
  });

  it('keeps the amount in micro units and skips native, bounced and foreign jettons', () => {
    expect(parseOwnerTransaction(tx({ lt: 1n, body: null }), JETTON)).toBeNull();
    expect(parseOwnerTransaction(tx({ lt: 2n }), JETTON)).toBeNull();
    expect(
      parseOwnerTransaction(
        tx({ lt: 3n, bounced: true, body: notification(1n, text('x')) }),
        JETTON,
      ),
    ).toBeNull();

    const foreign = parseOwnerTransaction(
      tx({ lt: 4n, src: OTHER, body: notification(5n, text('x')) }),
      JETTON,
    );
    expect(foreign?.jettonMaster).toBe(OTHER.toString());
    expect(foreign?.amount).toBeNull();

    const aborted = parseOwnerTransaction(
      tx({ lt: 5n, aborted: true, body: notification(5n, text('x')) }),
      JETTON,
    );
    expect(aborted?.success).toBe(false);
    expect(aborted?.amount).toBe(5n);
    expect(aborted?.comment).toBe('x');
  });

  it('accepts a notification whose compute was skipped for lack of gas', () => {
    const skipped = tx({
      lt: 6n,
      aborted: true,
      body: notification(1_000_000n, text('8cce4f33-d631-4882-a103-5744c429580a')),
    });
    skipped.description = {
      type: 'generic',
      aborted: true,
      creditFirst: true,
      computePhase: { type: 'skipped', reason: 'no-gas' },
      destroyed: false,
    };
    const parsed = parseOwnerTransaction(skipped, JETTON);
    expect(parsed?.success).toBe(true);
    expect(parsed?.amount).toBe(1_000_000n);
    expect(parsed?.comment).toBe('8cce4f33-d631-4882-a103-5744c429580a');
  });

  it('walks newer transactions back to the cursor', async () => {
    const page = Array.from({ length: TONCENTER_PAGE }, (_, index) =>
      tx({ lt: BigInt(100 - index) }),
    );
    const older = [tx({ lt: 50n }), tx({ lt: 10n })];
    const calls: Array<{ lt?: string; hash?: string }> = [];
    const loaded = await transactionsAfter(
      (opts) => {
        calls.push(opts);
        if (!opts.lt) return Promise.resolve(page);
        return Promise.resolve(older);
      },
      40n,
      TONCENTER_PAGE,
      5,
    );

    const oldest = page[page.length - 1];
    expect(calls[1]).toEqual({
      limit: TONCENTER_PAGE,
      lt: oldest?.lt.toString(),
      hash: oldest?.hash().toString('base64'),
    });
    expect(loaded.transactions.map((item) => item.lt)).toEqual([
      50n,
      ...page.map((item) => item.lt).reverse(),
    ]);
    expect(loaded.nextCursor).toBe(100n);
  });

  it('does not move the cursor when the page budget runs out', async () => {
    await expect(
      transactionsAfter(() => Promise.resolve([tx({ lt: 3n }), tx({ lt: 2n })]), 0n, 2, 1),
    ).rejects.toThrow('page budget');
  });
});

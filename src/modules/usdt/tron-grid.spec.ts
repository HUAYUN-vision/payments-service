import { USDT_TRON_CONTRACT } from './contracts';
import { parseTronTrc20, readTronBlock, tronEndpoint } from './tron-grid';

const TX = 'ab'.repeat(32);

function transfer(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    transaction_id: TX,
    token_info: { address: USDT_TRON_CONTRACT, decimals: 6 },
    block_timestamp: 246_000,
    from: 'TFrom',
    to: 'TTo',
    type: 'Transfer',
    value: '10500000',
    ...patch,
  };
}

describe('tron grid', () => {
  it('builds a TronGrid URL and keeps the API key out of it', () => {
    const url = tronEndpoint('https://api.trongrid.io', 'v1/accounts/TAddr/transactions/trc20', {
      only_to: 'true',
      min_timestamp: '1000',
      order_by: 'block_timestamp,asc',
    });

    const parsed = new URL(url);
    expect(parsed.origin).toBe('https://api.trongrid.io');
    expect(parsed.pathname).toBe('/v1/accounts/TAddr/transactions/trc20');
    expect(parsed.searchParams.get('only_to')).toBe('true');
    expect(parsed.searchParams.get('min_timestamp')).toBe('1000');
    expect(parsed.searchParams.get('order_by')).toBe('block_timestamp,asc');
    expect(url).not.toContain('secret');
  });

  it('parses a confirmed transfer and skips an approval', () => {
    const page = parseTronTrc20({
      success: true,
      data: [transfer({ transaction_id: TX.toUpperCase() }), transfer({ type: 'Approval' })],
      meta: { fingerprint: 'next', page_size: 2 },
    });

    expect(page.fingerprint).toBe('next');
    expect(page.transfers).toEqual([
      {
        blockTimestamp: 246_000n,
        txId: TX,
        contract: USDT_TRON_CONTRACT,
        from: 'TFrom',
        to: 'TTo',
        amount: 10_500_000n,
      },
    ]);
  });

  it('reads an empty page', () => {
    expect(parseTronTrc20({ success: true, data: [], meta: { page_size: 0 } })).toEqual({
      transfers: [],
      fingerprint: undefined,
    });
  });

  it('rejects a failed page and a transfer without an amount', () => {
    expect(() => parseTronTrc20({ success: false, error: 'rate limit' })).toThrow('rate limit');
    expect(() => parseTronTrc20({ success: true, data: [transfer({ value: 10 })] })).toThrow(
      'TRON amount is missing',
    );
  });

  it('reads a block header', () => {
    expect(
      readTronBlock({ block_header: { raw_data: { number: 101, timestamp: '303000' } } }),
    ).toEqual({ number: 101n, timestamp: 303_000n });
    expect(() => readTronBlock({})).toThrow('TRON block is missing');
  });
});

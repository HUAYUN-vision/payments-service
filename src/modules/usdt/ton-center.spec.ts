import { isToncenterBase } from './ton-center';

describe('TonCenter host', () => {
  it('recognizes toncenter and leaves TonAPI on its own path', () => {
    expect(isToncenterBase('https://toncenter.com/api/v2/jsonRPC')).toBe(true);
    expect(isToncenterBase('https://testnet.toncenter.com/api/v2/jsonRPC')).toBe(true);
    expect(isToncenterBase('https://tonapi.io')).toBe(false);
    expect(isToncenterBase('not a url')).toBe(false);
  });
});

import { USDT_ETHEREUM_CONTRACT } from './contracts';
import {
  addressToTopic,
  ETH_TRANSFER_TOPIC,
  hexQuantity,
  parseEthLogs,
  sameEthAddress,
} from './eth-logs';

const ADDRESS = '0x03A15a4bA10CD3fB3F897279A4C77f4cB20034D5';
const TX = '0x' + 'ab'.repeat(32);

describe('Ethereum logs', () => {
  it('pins the Transfer topic and the address topic', () => {
    expect(ETH_TRANSFER_TOPIC).toBe(
      '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
    );
    expect(addressToTopic(ADDRESS)).toBe(
      '0x00000000000000000000000003a15a4ba10cd3fb3f897279a4c77f4cb20034d5',
    );
    expect(hexQuantity(0n)).toBe('0x0');
    expect(hexQuantity(89n)).toBe('0x59');
    expect(sameEthAddress(ADDRESS, ADDRESS.toLowerCase())).toBe(true);
  });

  it('parses a USDT transfer and keeps chain order', () => {
    const logs = parseEthLogs([
      transfer({ block: 89, index: 1, amount: 10_500_001n }),
      transfer({ block: 88, index: 4, amount: 10_500_000n, tx: '0x' + '11'.repeat(32) }),
      { ...transfer({ block: 87 }), topics: ['0x' + '00'.repeat(32), '0x', '0x'] },
    ]);

    expect(logs.map((item) => item.blockNumber)).toEqual([88n, 89n]);
    expect(logs[0]).toMatchObject({
      txHash: '0x' + '11'.repeat(32),
      contract: USDT_ETHEREUM_CONTRACT.toLowerCase(),
      to: ADDRESS.toLowerCase(),
      amount: 10_500_000n,
      logIndex: 4,
      removed: false,
    });
    expect(logs[1].amount).toBe(10_500_001n);
  });

  it('rejects a payload that is not a log array', () => {
    expect(() => parseEthLogs({ logs: [] })).toThrow('Ethereum logs are missing');
    expect(() => parseEthLogs([transfer({ data: '0x' })])).toThrow(
      'Ethereum log amount is missing',
    );
  });
});

function transfer(patch: {
  block?: number;
  index?: number;
  amount?: bigint;
  tx?: string;
  data?: string;
}): Record<string, unknown> {
  const amount = patch.amount ?? 10_500_000n;
  return {
    address: USDT_ETHEREUM_CONTRACT,
    topics: [ETH_TRANSFER_TOPIC, addressToTopic('0x' + '11'.repeat(20)), addressToTopic(ADDRESS)],
    data: patch.data ?? '0x' + amount.toString(16).padStart(64, '0'),
    blockNumber: '0x' + (patch.block ?? 89).toString(16),
    transactionHash: patch.tx ?? TX,
    logIndex: '0x' + (patch.index ?? 0).toString(16),
  };
}

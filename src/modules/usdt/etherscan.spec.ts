import { addressToTopic, ETH_TRANSFER_TOPIC } from './eth-logs';
import { etherscanConfigured, etherscanEndpoint, readEtherscanResult } from './etherscan';

const ADDRESS = '0x03A15a4bA10CD3fB3F897279A4C77f4cB20034D5';

describe('Etherscan v2', () => {
  const filter = [
    {
      fromBlock: '0x51',
      toBlock: '0x59',
      address: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      topics: [ETH_TRANSFER_TOPIC, null, addressToTopic(ADDRESS)],
    },
  ];

  it('builds a mainnet request and keeps the API key out of the path only', () => {
    expect(etherscanConfigured('https://eth.test', undefined)).toBe(true);
    expect(etherscanConfigured('https://api.etherscan.io/v2/api', undefined)).toBe(false);
    expect(etherscanConfigured('https://api.etherscan.io/v2/api?apikey=from-url', undefined)).toBe(
      true,
    );

    const block = new URL(
      etherscanEndpoint('https://api.etherscan.io/v2/api', 'etherscan-key', 'eth_blockNumber', []),
    );
    expect(block.searchParams.get('chainid')).toBe('1');
    expect(block.searchParams.get('module')).toBe('proxy');
    expect(block.searchParams.get('action')).toBe('eth_blockNumber');
    expect(block.searchParams.get('apikey')).toBe('etherscan-key');

    const logs = new URL(
      etherscanEndpoint(
        'https://api.etherscan.io/v2/api?apikey=from-url',
        undefined,
        'eth_getLogs',
        filter,
      ),
    );
    expect(logs.searchParams.get('module')).toBe('logs');
    expect(logs.searchParams.get('action')).toBe('getLogs');
    expect(logs.searchParams.get('fromBlock')).toBe('81');
    expect(logs.searchParams.get('toBlock')).toBe('89');
    expect(logs.searchParams.get('topic0_2_opr')).toBe('and');
    expect(logs.searchParams.get('topic2')).toBe(addressToTopic(ADDRESS));
    expect(logs.searchParams.get('apikey')).toBe('from-url');
  });

  it('reads a block, an empty page and a refusal', () => {
    expect(readEtherscanResult({ jsonrpc: '2.0', id: 1, result: '0x10' }, 'eth_blockNumber')).toBe(
      '0x10',
    );
    expect(
      readEtherscanResult({ status: '0', message: 'No records found', result: [] }, 'eth_getLogs'),
    ).toEqual([]);
    expect(() =>
      readEtherscanResult(
        { status: '0', message: 'NOTOK', result: 'Missing/Invalid API Key' },
        'eth_blockNumber',
      ),
    ).toThrow('Missing/Invalid API Key');
  });
});

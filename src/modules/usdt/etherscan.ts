/** getLogs на Etherscan принимает не больше тысячи блоков за запрос. */
export const ETHERSCAN_LOG_SPAN = 1_000n;
const ETHEREUM_CHAIN_ID = '1';

/** `USDT_ETH_RPC_URL` может быть JSON-RPC или Etherscan API v2. */
export function isEtherscanBase(base: string): boolean {
  try {
    const host = new URL(base).hostname.toLowerCase();
    return host === 'etherscan.io' || host.endsWith('.etherscan.io');
  } catch {
    return false;
  }
}

/** Обычный RPC ключа не требует. У Etherscan ключ лежит в env или в query `apikey`. */
export function etherscanConfigured(base: string, apiKey: string | undefined): boolean {
  if (!isEtherscanBase(base)) return true;
  return Boolean(apiKey?.trim() || etherscanKey(base));
}

/**
 * GET Etherscan v2. chainid 1 — Ethereum mainnet, контракт USDT живёт там.
 * Ключ в строку запроса кладётся здесь и в лог не попадает: URL наружу не пишем.
 */
export function etherscanEndpoint(
  base: string,
  apiKey: string | undefined,
  method: string,
  params: unknown[],
): string {
  const url = new URL(base);
  const key = apiKey?.trim() || etherscanKey(base);
  if (!key) throw new Error('Etherscan API key is missing');
  url.searchParams.set('chainid', ETHEREUM_CHAIN_ID);
  url.searchParams.set('apikey', key);
  for (const [name, value] of Object.entries(etherscanQuery(method, params))) {
    url.searchParams.set(name, value);
  }
  return url.toString();
}

/**
 * Успешный proxy — JSON-RPC `{ result }`.
 * Успешные логи — `{ status: "1", result: [...] }`.
 * Пустая страница — `No records found`, это не ошибка.
 * `status: "0"` с текстом в `result` — отказ, его и пишем в лог.
 */
export function readEtherscanResult(payload: unknown, method: string): unknown {
  if (!isRecord(payload)) throw new Error('Ethereum RPC response is missing');
  if (payload.error != null) {
    throw new Error(`Ethereum RPC ${method} failed: ${errorDetail(payload.error)}`);
  }
  if (payload.status === '0' || payload.status === 0) {
    const detail =
      typeof payload.result === 'string' ? payload.result : errorDetail(payload.message);
    if (isEmptyPage(detail, payload.message)) return [];
    throw new Error(`Ethereum RPC ${method} failed: ${detail}`);
  }
  if (!('result' in payload)) throw new Error('Ethereum RPC response is missing');
  return payload.result;
}

function etherscanQuery(method: string, params: unknown[]): Record<string, string> {
  if (method === 'eth_blockNumber') return { module: 'proxy', action: 'eth_blockNumber' };
  if (method === 'eth_getLogs') {
    const filter = readLogFilter(params);
    return {
      module: 'logs',
      action: 'getLogs',
      address: filter.address,
      fromBlock: decimalBlock(filter.fromBlock),
      toBlock: decimalBlock(filter.toBlock),
      topic0: filter.topic0,
      topic2: filter.topic2,
      topic0_2_opr: 'and',
    };
  }
  throw new Error(`Ethereum RPC ${method} failed`);
}

function readLogFilter(params: unknown[]): {
  address: string;
  fromBlock: string;
  toBlock: string;
  topic0: string;
  topic2: string;
} {
  const filter = params[0];
  if (!isRecord(filter)) throw new Error('Ethereum logs are missing');
  const topics = readTopics(filter.topics);
  const topic0 = topics[0];
  const topic2 = topics[2];
  if (
    typeof filter.address !== 'string' ||
    typeof filter.fromBlock !== 'string' ||
    typeof filter.toBlock !== 'string' ||
    typeof topic0 !== 'string' ||
    typeof topic2 !== 'string'
  ) {
    throw new Error('Ethereum logs are missing');
  }
  return {
    address: filter.address,
    fromBlock: filter.fromBlock,
    toBlock: filter.toBlock,
    topic0,
    topic2,
  };
}

function readTopics(value: unknown): readonly unknown[] {
  if (!Array.isArray(value) || value.length < 3) throw new Error('Ethereum log topics are missing');
  return unknownItems(value);
}

function decimalBlock(value: string): string {
  if (!/^0x[0-9a-fA-F]+$/.test(value)) throw new Error('bad hex quantity');
  return BigInt(value).toString();
}

function etherscanKey(base: string): string | undefined {
  try {
    const key = new URL(base).searchParams.get('apikey')?.trim();
    return key || undefined;
  } catch {
    return undefined;
  }
}

function isEmptyPage(detail: string, message: unknown): boolean {
  const text = `${detail} ${typeof message === 'string' ? message : ''}`.toLowerCase();
  return text.includes('no records found') || text.includes('no transactions found');
}

function errorDetail(error: unknown): string {
  if (typeof error === 'string') return error.slice(0, 300);
  if (isRecord(error) && typeof error.message === 'string') return error.message.slice(0, 300);
  return 'request failed';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Граница типа: Array.isArray сужает к any[], параметр unknown[] возвращает проверяемые элементы. */
function unknownItems(value: unknown[]): readonly unknown[] {
  return value;
}

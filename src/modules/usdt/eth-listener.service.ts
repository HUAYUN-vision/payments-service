import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, type Repository } from 'typeorm';
import { AppConfigService } from '../../config/app-config.service';
import { CallbacksService } from '../callbacks/callbacks.service';
import {
  InvoiceEntity,
  InvoiceProvider,
  InvoiceStatus,
  UsdtNetwork,
} from '../database/entities/invoice.entity';
import { UsdtCursorEntity } from '../database/entities/usdt-cursor.entity';
import { microToDecimal, toMicroUsdt } from './amount';
import { USDT_ETHEREUM_CONTRACT } from './contracts';
import {
  ETHERSCAN_LOG_SPAN,
  etherscanConfigured,
  etherscanEndpoint,
  isEtherscanBase,
  readEtherscanResult,
} from './etherscan';
import {
  addressToTopic,
  ETH_TRANSFER_TOPIC,
  hexQuantity,
  parseEthLogs,
  readHexQuantity,
  sameEthAddress,
  type EthTransfer,
} from './eth-logs';
import { UsdtWalletService } from './usdt-wallet.service';

/** Как у YooKassa: вебхука сети нет, pending подтягиваем сами. */
const POLL_INTERVAL_MS = 15_000;
/** Публичные RPC режут eth_getLogs длиннее пары тысяч блоков. */
const BLOCK_CHUNK = 2_000n;
/** Один тик не листает историю без конца: остаток подхватит следующий. */
const MAX_CHUNKS = 20;
const PG_UNIQUE_VIOLATION = '23505';

/**
 * Слушает входящие Transfer официального USDT на Ethereum-адрес приёма.
 * Курсор — последний разобранный блок. Следующий eth_getLogs начинается со следующего.
 * До конца разбора диапазона курсор не двигается.
 * Повтор того же перевода не закрывает инвойс второй раз: markPaid берёт только pending.
 */
@Injectable()
export class UsdtEthereumListener implements OnModuleInit {
  private readonly logger = new Logger(UsdtEthereumListener.name);
  private polling = false;

  constructor(
    private readonly config: AppConfigService,
    private readonly wallet: UsdtWalletService,
    @InjectRepository(InvoiceEntity) private readonly invoices: Repository<InvoiceEntity>,
    @InjectRepository(UsdtCursorEntity) private readonly cursors: Repository<UsdtCursorEntity>,
    private readonly callbacks: CallbacksService,
  ) {}

  async onModuleInit(): Promise<void> {
    const url = this.config.get('USDT_ETH_RPC_URL');
    if (!this.wallet.addresses?.ethereum || !url) return;
    if (!this.ready()) {
      this.logger.warn('USDT Ethereum is off: Etherscan API key is missing');
      return;
    }
    try {
      await this.ensureCursor();
    } catch (error) {
      this.logger.error(`USDT Ethereum cursor init failed: ${errorText(error)}`);
    }
  }

  @Interval('usdt-ethereum-poll', POLL_INTERVAL_MS)
  async pollPending(): Promise<void> {
    try {
      await this.poll();
    } catch (error) {
      this.logger.error(`USDT Ethereum poll failed: ${errorText(error)}`);
    }
  }

  /** Разобрать новые переводы. GET инвойса зовёт тот же метод, что и интервал. */
  async poll(): Promise<void> {
    if (this.polling || !this.ready()) return;
    this.polling = true;
    try {
      await this.scan();
    } finally {
      this.polling = false;
    }
  }

  private ready(): boolean {
    const url = this.config.get('USDT_ETH_RPC_URL');
    return Boolean(
      this.wallet.addresses?.ethereum &&
      url &&
      etherscanConfigured(url, this.config.get('USDT_ETH_API_KEY')),
    );
  }

  private address(): string {
    const ethereum = this.wallet.addresses?.ethereum;
    if (!ethereum) throw new Error('USDT wallet is not configured');
    return ethereum;
  }

  private async scan(): Promise<void> {
    const address = this.address();
    let cursor = BigInt(await this.ensureCursor());
    const head = await this.blockNumber();
    const confirmations = BigInt(this.config.get('USDT_ETH_CONFIRMATIONS'));
    // Блок перевода считается первым подтверждением. 12 при голове 100 закрывает блоки до 89.
    if (head + 1n < confirmations) return;
    const safe = head - confirmations + 1n;
    if (cursor >= safe) return;

    for (let chunk = 0; chunk < MAX_CHUNKS; chunk++) {
      const from = cursor + 1n;
      if (from > safe) return;
      const span = isEtherscanBase(this.rpcUrl()) ? ETHERSCAN_LOG_SPAN : BLOCK_CHUNK;
      const to = from + span - 1n < safe ? from + span - 1n : safe;
      const transfers = parseEthLogs(await this.getLogs(address, from, to));
      for (const transfer of transfers) {
        if (transfer.blockNumber < from || transfer.blockNumber > to) {
          this.logger.warn(
            `ETH ${transfer.txHash} block ${transfer.blockNumber} is outside ${from}..${to}`,
          );
          continue;
        }
        await this.apply(address, transfer);
      }
      cursor = to;
      // Диапазон уже разобран: упавший следующий запрос не откатывает его.
      await this.cursors.update({ network: UsdtNetwork.ETHEREUM }, { cursor: cursor.toString() });
      if (to === safe) return;
    }
  }

  /**
   * Первая строка курсора — текущая голова, без разбора старых переводов.
   * Этот блок уже в курсоре и следующим опросом не оплачивается.
   */
  private async ensureCursor(): Promise<string> {
    const existing = await this.cursors.findOneBy({ network: UsdtNetwork.ETHEREUM });
    if (existing) {
      if (!/^\d+$/.test(existing.cursor)) {
        throw new Error(`bad Ethereum cursor "${existing.cursor}"`);
      }
      return existing.cursor;
    }

    const cursor = (await this.blockNumber()).toString();
    try {
      await this.cursors.insert({ network: UsdtNetwork.ETHEREUM, cursor });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
    const saved = await this.cursors.findOneBy({ network: UsdtNetwork.ETHEREUM });
    if (!saved || !/^\d+$/.test(saved.cursor)) {
      throw new Error('USDT Ethereum cursor was not saved');
    }
    this.logger.log(`USDT Ethereum cursor started at ${saved.cursor}`);
    return saved.cursor;
  }

  private async apply(ourAddress: string, transfer: EthTransfer): Promise<void> {
    const hash = transfer.txHash;
    if (transfer.removed) {
      this.logger.warn(`ETH ${hash} was removed`);
      return;
    }
    if (!sameEthAddress(transfer.contract, USDT_ETHEREUM_CONTRACT)) {
      this.logger.warn(`ETH ${hash} token ${transfer.contract} is not USDT`);
      return;
    }
    if (!sameEthAddress(transfer.to, ourAddress)) {
      this.logger.debug(`ETH ${hash} is not incoming`);
      return;
    }

    const invoice = await this.findInvoice(transfer.amount);
    if (!invoice) {
      this.logger.warn(`ETH ${hash} amount ${transfer.amount} matches no invoice`);
      return;
    }
    if (invoice.status === InvoiceStatus.PAID) return;
    if (invoice.status !== InvoiceStatus.PENDING) {
      this.logger.warn(`ETH ${hash} invoice ${invoice.id} is ${invoice.status}`);
      return;
    }

    const expected = toMicroUsdt(invoice.payAmount ?? invoice.amount);
    if (transfer.amount !== expected) {
      this.logger.warn(
        `ETH ${hash} amount ${transfer.amount} != ${expected} for invoice ${invoice.id}`,
      );
      return;
    }
    if (!invoice.externalId) {
      this.logger.error(`USDT invoice ${invoice.id} has no external id`);
      return;
    }

    // Хеш пишем, пока строка ещё pending. markPaid сам переводит статус и шлёт invoice.paid.
    const updated = await this.invoices.update(
      { id: invoice.id, status: InvoiceStatus.PENDING },
      { txHash: hash },
    );
    if (!updated.affected) {
      const current = await this.invoices.findOneBy({ id: invoice.id });
      if (current?.status !== InvoiceStatus.PAID) {
        this.logger.warn(`ETH ${hash} left invoice ${invoice.id} ${current?.status ?? 'missing'}`);
      }
      return;
    }
    const paid = await this.callbacks.markPaid(InvoiceProvider.USDT, invoice.externalId);
    if (!paid) {
      this.logger.warn(`ETH ${hash} did not pay invoice ${invoice.id}`);
      return;
    }
    this.logger.log(`ETH ${hash} paid invoice ${invoice.id}`);
  }

  /**
   * Сначала pending: хвост снова занимают после paid, и старая строка не должна заслонить новую.
   * Потом paid, чтобы повтор той же транзакции прошёл молча, а не как отмена.
   */
  private async findInvoice(micro: bigint): Promise<InvoiceEntity | null> {
    const rows: unknown = await this.invoices.query(
      `SELECT id
         FROM invoices
        WHERE provider = $1
          AND network = $2
          AND pay_amount = $3::numeric
        ORDER BY CASE "status" WHEN 'pending' THEN 0 WHEN 'paid' THEN 1 ELSE 2 END
        LIMIT 1`,
      [InvoiceProvider.USDT, UsdtNetwork.ETHEREUM, microToDecimal(micro)],
    );
    const id = firstId(rows);
    if (!id) return null;
    return this.invoices.findOneBy({ id });
  }

  private async blockNumber(): Promise<bigint> {
    return readHexQuantity(await this.rpc('eth_blockNumber', []));
  }

  private async getLogs(address: string, from: bigint, to: bigint): Promise<unknown> {
    return this.rpc('eth_getLogs', [
      {
        fromBlock: hexQuantity(from),
        toBlock: hexQuantity(to),
        address: USDT_ETHEREUM_CONTRACT,
        topics: [ETH_TRANSFER_TOPIC, null, addressToTopic(address)],
      },
    ]);
  }

  /** URL в лог не пишем: в нём бывает ключ RPC. */
  private async rpc(method: string, params: unknown[]): Promise<unknown> {
    const url = this.rpcUrl();
    if (isEtherscanBase(url)) return this.etherscan(url, method, params);
    return this.jsonRpc(url, method, params);
  }

  private rpcUrl(): string {
    const url = this.config.get('USDT_ETH_RPC_URL');
    if (!url) throw new Error('Ethereum RPC is not configured');
    return url;
  }

  private async etherscan(url: string, method: string, params: unknown[]): Promise<unknown> {
    const endpoint = etherscanEndpoint(url, this.config.get('USDT_ETH_API_KEY'), method, params);
    const payload = await this.request(method, endpoint, { method: 'GET' });
    return readEtherscanResult(payload, method);
  }

  private async jsonRpc(url: string, method: string, params: unknown[]): Promise<unknown> {
    const payload = await this.request(method, url, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!isRecord(payload)) throw new Error('Ethereum RPC response is missing');
    if (payload.error != null) {
      this.logger.error(`ETH ${method} error: ${rpcErrorMessage(payload.error)}`);
      throw new Error(`Ethereum RPC ${method} failed`);
    }
    if (!('result' in payload)) throw new Error('Ethereum RPC response is missing');
    return payload.result;
  }

  private async request(
    method: string,
    url: string,
    init: { method: 'GET' | 'POST'; body?: string },
  ): Promise<unknown> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (init.body) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await fetch(url, {
        method: init.method,
        headers,
        body: init.body,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      // В cause у fetch бывает URL с ключом, поэтому наружу идёт только короткое сообщение.
      const detail = error instanceof Error ? error.message : 'request failed';
      this.logger.error(`ETH ${method} network error: ${detail}`);
      throw new Error('Ethereum RPC is unavailable', { cause: error });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      this.logger.error(`ETH ${method} -> ${res.status}: ${text.slice(0, 300)}`);
      throw new Error(`Ethereum RPC HTTP ${res.status}`);
    }
    try {
      return (await res.json()) as unknown;
    } catch (error) {
      throw new Error('Ethereum RPC is unavailable', { cause: error });
    }
  }
}

function firstId(rows: unknown): string | undefined {
  if (!Array.isArray(rows)) return undefined;
  for (const row of unknownItems(rows)) {
    if (typeof row !== 'object' || row === null || !('id' in row)) return undefined;
    return typeof row.id === 'string' ? row.id : undefined;
  }
  return undefined;
}

/** Граница типа: Array.isArray сужает к any[], параметр unknown[] возвращает проверяемые элементы. */
function unknownItems(value: unknown[]): readonly unknown[] {
  return value;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'request failed';
}

function rpcErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error.slice(0, 300);
  if (isRecord(error) && typeof error.message === 'string') return error.message.slice(0, 300);
  return 'request failed';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof QueryFailedError &&
    (error.driverError as { code?: string } | undefined)?.code === PG_UNIQUE_VIOLATION
  );
}

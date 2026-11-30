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
import { USDT_TRON_CONTRACT } from './contracts';
import {
  TRON_PAGE_LIMIT,
  parseTronTrc20,
  readTronBlock,
  tronEndpoint,
  type TronTransfer,
} from './tron-grid';
import { UsdtWalletService } from './usdt-wallet.service';

/** Как у YooKassa: вебхука сети нет, pending подтягиваем сами. */
const POLL_INTERVAL_MS = 15_000;
/** Один тик не листает историю без конца: остаток подхватит следующий. */
const TRON_BLOCK_CHUNK = 2_000n;
const MAX_CHUNKS = 20;
const MAX_PAGES = 20;
const PG_UNIQUE_VIOLATION = '23505';

/**
 * Слушает входящие TRC-20 Transfer официального USDT на TRON-адрес приёма.
 * Курсор — последний разобранный блок. Следующий запрос начинается со следующего.
 * До конца разбора диапазона курсор не двигается.
 * Повтор того же перевода не закрывает инвойс второй раз: markPaid берёт только pending.
 */
@Injectable()
export class UsdtTronListener implements OnModuleInit {
  private readonly logger = new Logger(UsdtTronListener.name);
  private polling = false;

  constructor(
    private readonly config: AppConfigService,
    private readonly wallet: UsdtWalletService,
    @InjectRepository(InvoiceEntity) private readonly invoices: Repository<InvoiceEntity>,
    @InjectRepository(UsdtCursorEntity) private readonly cursors: Repository<UsdtCursorEntity>,
    private readonly callbacks: CallbacksService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!this.wallet.addresses?.tron) return;
    const url = this.config.get('USDT_TRON_API_URL');
    const key = this.config.get('USDT_TRON_API_KEY');
    if (!url && !key) return;
    if (!this.ready()) {
      this.logger.warn('USDT TRON is off: API URL or key is missing');
      return;
    }
    try {
      await this.ensureCursor();
    } catch (error) {
      this.logger.error(`USDT TRON cursor init failed: ${errorText(error)}`);
    }
  }

  @Interval('usdt-tron-poll', POLL_INTERVAL_MS)
  async pollPending(): Promise<void> {
    try {
      await this.poll();
    } catch (error) {
      this.logger.error(`USDT TRON poll failed: ${errorText(error)}`);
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
    return Boolean(
      this.wallet.addresses?.tron &&
      this.config.get('USDT_TRON_API_URL') &&
      this.config.get('USDT_TRON_API_KEY'),
    );
  }

  private address(): string {
    const tron = this.wallet.addresses?.tron;
    if (!tron) throw new Error('USDT wallet is not configured');
    return tron;
  }

  private async scan(): Promise<void> {
    const address = this.address();
    let cursor = BigInt(await this.ensureCursor());
    const head = await this.blockNumber();
    const confirmations = BigInt(this.config.get('USDT_TRON_CONFIRMATIONS'));
    // Блок перевода считается первым подтверждением. 19 при голове 100 закрывает блоки до 82.
    if (head + 1n < confirmations) return;
    const safe = head - confirmations + 1n;
    if (cursor >= safe) return;

    for (let chunk = 0; chunk < MAX_CHUNKS; chunk++) {
      const from = cursor + 1n;
      if (from > safe) return;
      const to = from + TRON_BLOCK_CHUNK - 1n < safe ? from + TRON_BLOCK_CHUNK - 1n : safe;
      const fromBlock = await this.blockAt(from);
      const toBlock = from === to ? fromBlock : await this.blockAt(to);
      if (fromBlock.timestamp > toBlock.timestamp) {
        throw new Error('TRON block timestamp went backwards');
      }
      const transfers = await this.transfers(address, fromBlock.timestamp, toBlock.timestamp);
      for (const transfer of transfers) {
        if (
          transfer.blockTimestamp < fromBlock.timestamp ||
          transfer.blockTimestamp > toBlock.timestamp
        ) {
          this.logger.warn(
            `TRON ${transfer.txId} timestamp ${transfer.blockTimestamp} is outside ${fromBlock.timestamp}..${toBlock.timestamp}`,
          );
          continue;
        }
        await this.apply(address, transfer);
      }
      cursor = to;
      // Диапазон уже разобран: упавший следующий запрос не откатывает его.
      await this.cursors.update({ network: UsdtNetwork.TRON }, { cursor: cursor.toString() });
      if (to === safe) return;
    }
  }

  /**
   * Первая строка курсора — текущая голова, без разбора старых переводов.
   * Этот блок уже в курсоре и следующим опросом не оплачивается.
   */
  private async ensureCursor(): Promise<string> {
    const existing = await this.cursors.findOneBy({ network: UsdtNetwork.TRON });
    if (existing) {
      if (!/^\d+$/.test(existing.cursor)) throw new Error(`bad TRON cursor "${existing.cursor}"`);
      return existing.cursor;
    }

    const cursor = (await this.blockNumber()).toString();
    try {
      await this.cursors.insert({ network: UsdtNetwork.TRON, cursor });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
    const saved = await this.cursors.findOneBy({ network: UsdtNetwork.TRON });
    if (!saved || !/^\d+$/.test(saved.cursor)) throw new Error('USDT TRON cursor was not saved');
    this.logger.log(`USDT TRON cursor started at ${saved.cursor}`);
    return saved.cursor;
  }

  private async apply(ourAddress: string, transfer: TronTransfer): Promise<void> {
    const hash = transfer.txId;
    if (transfer.contract !== USDT_TRON_CONTRACT) {
      this.logger.warn(`TRON ${hash} token ${transfer.contract} is not USDT`);
      return;
    }
    if (transfer.to !== ourAddress) {
      this.logger.debug(`TRON ${hash} is not incoming`);
      return;
    }

    const invoice = await this.findInvoice(transfer.amount);
    if (!invoice) {
      this.logger.warn(`TRON ${hash} amount ${transfer.amount} matches no invoice`);
      return;
    }
    if (invoice.status === InvoiceStatus.PAID) return;
    if (invoice.status !== InvoiceStatus.PENDING) {
      this.logger.warn(`TRON ${hash} invoice ${invoice.id} is ${invoice.status}`);
      return;
    }

    const expected = toMicroUsdt(invoice.payAmount ?? invoice.amount);
    if (transfer.amount !== expected) {
      this.logger.warn(
        `TRON ${hash} amount ${transfer.amount} != ${expected} for invoice ${invoice.id}`,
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
        this.logger.warn(`TRON ${hash} left invoice ${invoice.id} ${current?.status ?? 'missing'}`);
      }
      return;
    }
    const paid = await this.callbacks.markPaid(InvoiceProvider.USDT, invoice.externalId);
    if (!paid) {
      this.logger.warn(`TRON ${hash} did not pay invoice ${invoice.id}`);
      return;
    }
    this.logger.log(`TRON ${hash} paid invoice ${invoice.id}`);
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
      [InvoiceProvider.USDT, UsdtNetwork.TRON, microToDecimal(micro)],
    );
    const id = firstId(rows);
    if (!id) return null;
    return this.invoices.findOneBy({ id });
  }

  private async blockNumber(): Promise<bigint> {
    return readTronBlock(await this.post('wallet/getnowblock', {})).number;
  }

  private async blockAt(number: bigint): Promise<{ number: bigint; timestamp: bigint }> {
    const block = readTronBlock(
      await this.post('wallet/getblockbynum', { num: blockParam(number) }),
    );
    if (block.number !== number) throw new Error('TRON block number mismatch');
    return block;
  }

  private async transfers(address: string, from: bigint, to: bigint): Promise<TronTransfer[]> {
    const found: TronTransfer[] = [];
    let fingerprint: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await this.trc20(address, from, to, fingerprint);
      const parsed = parseTronTrc20(body);
      found.push(...parsed.transfers);
      if (!parsed.fingerprint) return found;
      if (parsed.fingerprint === fingerprint)
        throw new Error('TRON trc20 fingerprint did not advance');
      fingerprint = parsed.fingerprint;
    }
    throw new Error('TRON trc20 page limit reached');
  }

  private async trc20(
    address: string,
    from: bigint,
    to: bigint,
    fingerprint: string | undefined,
  ): Promise<unknown> {
    const query: Record<string, string> = {
      only_confirmed: 'true',
      only_to: 'true',
      limit: String(TRON_PAGE_LIMIT),
      contract_address: USDT_TRON_CONTRACT,
      min_timestamp: from.toString(),
      max_timestamp: to.toString(),
      order_by: 'block_timestamp,asc',
    };
    if (fingerprint) query.fingerprint = fingerprint;
    const url = tronEndpoint(
      this.base(),
      `v1/accounts/${encodeURIComponent(address)}/transactions/trc20`,
      query,
    );
    return this.request('trc20', url, { method: 'GET' });
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    return this.request(path, tronEndpoint(this.base(), path), {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  private base(): string {
    const url = this.config.get('USDT_TRON_API_URL');
    if (!url) throw new Error('TRON API is not configured');
    return url;
  }

  /** URL в лог не пишем. Ключ лежит в заголовке и в сообщение об ошибке не попадает. */
  private async request(
    method: string,
    url: string,
    init: { method: 'GET' | 'POST'; body?: string },
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'TRON-PRO-API-KEY': this.apiKey(),
    };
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
      const detail = error instanceof Error ? error.message : 'request failed';
      this.logger.error(`TRON ${method} network error: ${detail}`);
      throw new Error('TRON is unavailable', { cause: error });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      this.logger.error(`TRON ${method} -> ${res.status}: ${text.slice(0, 300)}`);
      throw new Error(`TRON HTTP ${res.status}`);
    }
    try {
      return (await res.json()) as unknown;
    } catch (error) {
      throw new Error('TRON is unavailable', { cause: error });
    }
  }

  private apiKey(): string {
    const key = this.config.get('USDT_TRON_API_KEY');
    if (!key) throw new Error('TRON API key is missing');
    return key;
  }
}

function blockParam(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('TRON block number is too large');
  return Number(value);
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

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof QueryFailedError &&
    (error.driverError as { code?: string } | undefined)?.code === PG_UNIQUE_VIOLATION
  );
}

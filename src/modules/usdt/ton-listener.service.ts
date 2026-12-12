import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Address, type Transaction } from '@ton/core';
import { JettonMaster, TonClient } from '@ton/ton';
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
import { toMicroUsdt } from './amount';
import { USDT_TON_MASTER } from './contracts';
import { isToncenterBase } from './ton-center';
import { headCursor, parseTonEvents, sameTonAddress, type TonJettonTransfer } from './ton-events';
import { parseOwnerTransaction, TONCENTER_PAGE, transactionsAfter } from './ton-tx';
import { UsdtWalletService } from './usdt-wallet.service';

/** Как у YooKassa: вебхука сети нет, pending подтягиваем сами. */
const POLL_INTERVAL_MS = 15_000;
/** TonAPI отдаёт не больше 100 событий за запрос. */
const PAGE_LIMIT = 100;
/** Один тик не листает историю без конца: остаток подхватит следующий. */
const MAX_PAGES = 20;
const PG_UNIQUE_VIOLATION = '23505';

/**
 * Слушает входящие jetton на TON-адрес приёма.
 * Курсор — lt последнего разобранного события. До конца разбора страницы он не двигается,
 * поэтому повтор того же перевода не закрывает инвойс второй раз: markPaid берёт только pending.
 */
@Injectable()
export class UsdtTonListener implements OnModuleInit {
  private readonly logger = new Logger(UsdtTonListener.name);
  private polling = false;
  /** Jetton-кошелёк USDT этого адреса. Мастер один, владелец один, адрес не меняется. */
  private jettonWallet: Address | null = null;

  constructor(
    private readonly config: AppConfigService,
    private readonly wallet: UsdtWalletService,
    @InjectRepository(InvoiceEntity) private readonly invoices: Repository<InvoiceEntity>,
    @InjectRepository(UsdtCursorEntity) private readonly cursors: Repository<UsdtCursorEntity>,
    private readonly callbacks: CallbacksService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!this.ready()) return;
    try {
      await this.ensureCursor(this.address());
    } catch (error) {
      this.logger.error('USDT TON cursor init failed', error);
    }
  }

  @Interval('usdt-ton-poll', POLL_INTERVAL_MS)
  async pollPending(): Promise<void> {
    try {
      await this.poll();
    } catch (error) {
      this.logger.error('USDT TON poll failed', error);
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
      this.wallet.addresses?.ton &&
      this.config.get('USDT_TON_API_URL') &&
      this.config.get('USDT_TON_API_KEY'),
    );
  }

  private address(): string {
    const ton = this.wallet.addresses?.ton;
    if (!ton) throw new Error('USDT wallet is not configured');
    return ton;
  }

  private async scan(): Promise<void> {
    const address = this.address();
    if (isToncenterBase(this.tonBase())) {
      await this.scanToncenter(address);
      return;
    }
    let cursor = await this.ensureCursor(address);
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await this.loadEvents(address, {
        limit: String(PAGE_LIMIT),
        subject_only: 'true',
        sort_order: 'asc',
        after_lt: cursor,
      });
      const parsed = parseTonEvents(body, BigInt(cursor));
      for (const transfer of parsed.transfers) {
        await this.apply(address, transfer);
      }
      if (parsed.nextCursor == null || parsed.nextCursor <= BigInt(cursor)) return;
      cursor = parsed.nextCursor.toString();
      // Страница уже разобрана: упавший следующий запрос не откатывает этот диапазон.
      await this.cursors.update({ network: UsdtNetwork.TON }, { cursor });
      if (parsed.incomplete || parsed.eventCount < PAGE_LIMIT) return;
    }
  }

  /**
   * Первая строка курсора — текущая голова, без разбора старых переводов.
   * Пустой ответ TonAPI оставляет "0": на новом адресе истории нет.
   */
  private async ensureCursor(address: string): Promise<string> {
    const existing = await this.cursors.findOneBy({ network: UsdtNetwork.TON });
    if (existing) {
      if (!/^\d+$/.test(existing.cursor)) throw new Error(`bad TON cursor "${existing.cursor}"`);
      return existing.cursor;
    }

    const cursor = isToncenterBase(this.tonBase())
      ? await this.toncenterHead(address)
      : headCursor(
          await this.loadEvents(address, {
            limit: '1',
            subject_only: 'true',
            sort_order: 'desc',
          }),
        );
    try {
      await this.cursors.insert({ network: UsdtNetwork.TON, cursor });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
    const saved = await this.cursors.findOneBy({ network: UsdtNetwork.TON });
    if (!saved || !/^\d+$/.test(saved.cursor)) throw new Error('USDT TON cursor was not saved');
    this.logger.log(`USDT TON cursor started at ${saved.cursor}`);
    return saved.cursor;
  }

  private async apply(ourAddress: string, transfer: TonJettonTransfer): Promise<void> {
    const hash = transfer.txHash;
    if (!transfer.recipient || !sameTonAddress(transfer.recipient, ourAddress)) {
      this.logger.debug(`TON ${hash} is not incoming`);
      return;
    }
    if (!transfer.success) {
      this.logger.warn(`TON ${hash} failed`);
      return;
    }
    if (!transfer.jettonMaster || !sameTonAddress(transfer.jettonMaster, USDT_TON_MASTER)) {
      this.logger.warn(`TON ${hash} token ${transfer.jettonMaster ?? 'unknown'} is not USDT`);
      return;
    }
    if (transfer.amount == null) {
      this.logger.warn(`TON ${hash} has no amount`);
      return;
    }
    if (!transfer.comment) {
      this.logger.warn(`TON ${hash} has no comment`);
      return;
    }

    const invoice = await this.invoices.findOneBy({
      provider: InvoiceProvider.USDT,
      network: UsdtNetwork.TON,
      memo: transfer.comment,
    });
    if (!invoice) {
      this.logger.warn(`TON ${hash} comment ${transfer.comment.slice(0, 128)} matches no invoice`);
      return;
    }
    if (invoice.status === InvoiceStatus.PAID) return;
    if (invoice.status !== InvoiceStatus.PENDING) {
      this.logger.warn(`TON ${hash} invoice ${invoice.id} is ${invoice.status}`);
      return;
    }

    const expected = toMicroUsdt(invoice.payAmount ?? invoice.amount);
    if (transfer.amount !== expected) {
      this.logger.warn(
        `TON ${hash} amount ${transfer.amount} != ${expected} for invoice ${invoice.id}`,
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
        this.logger.warn(`TON ${hash} left invoice ${invoice.id} ${current?.status ?? 'missing'}`);
      }
      return;
    }
    const paid = await this.callbacks.markPaid(InvoiceProvider.USDT, invoice.externalId);
    if (!paid) {
      this.logger.warn(`TON ${hash} did not pay invoice ${invoice.id}`);
      return;
    }
    this.logger.log(`TON ${hash} paid invoice ${invoice.id}`);
  }

  /**
   * TonCenter v2 jsonRPC, как в passimx-vpn-bot: getTransactions и разбор transfer_notification.
   * v3 jetton/transfers на этом ключе отвечает 500 timeout, поэтому его не зовём.
   */
  private async scanToncenter(address: string): Promise<void> {
    const cursor = BigInt(await this.ensureCursor(address));
    const owner = Address.parse(address);
    const client = this.tonClient();
    const jettonWallet = await this.usdtJettonWallet(client, owner);
    const loaded = await transactionsAfter(
      (opts) => this.tonTransactions(client, owner, opts),
      cursor,
      TONCENTER_PAGE,
      MAX_PAGES,
    );
    for (const tx of loaded.transactions) {
      const transfer = parseOwnerTransaction(tx, jettonWallet);
      if (transfer) await this.apply(address, transfer);
    }
    if (loaded.nextCursor != null) {
      await this.cursors.update(
        { network: UsdtNetwork.TON },
        { cursor: loaded.nextCursor.toString() },
      );
    }
    // Курсор уже ушёл вперёд, когда уведомление без газа было отброшено.
    // Пока есть pending, последняя страница читается снова и такая оплата закрывается.
    await this.replayRecent(address, jettonWallet);
  }

  private async replayRecent(address: string, jettonWallet: Address): Promise<void> {
    const pending = await this.invoices.count({
      where: {
        provider: InvoiceProvider.USDT,
        network: UsdtNetwork.TON,
        status: InvoiceStatus.PENDING,
      },
    });
    if (pending === 0) return;
    const recent = await this.tonTransactions(this.tonClient(), Address.parse(address), {
      limit: TONCENTER_PAGE,
    });
    for (const tx of recent) {
      const transfer = parseOwnerTransaction(tx, jettonWallet);
      if (transfer) await this.apply(address, transfer);
    }
  }

  /** Первая транзакция аккаунта — уже в блоке. Её не оплачиваем, с неё начинается курсор. */
  private async toncenterHead(address: string): Promise<string> {
    const [head] = await this.tonTransactions(this.tonClient(), Address.parse(address), {
      limit: 1,
    });
    return head ? head.lt.toString() : '0';
  }

  private tonClient(): TonClient {
    const endpoint = this.tonBase();
    const apiKey = this.config.get('USDT_TON_API_KEY');
    if (!apiKey) throw new Error('TON API is not configured');
    return new TonClient({ endpoint, apiKey, timeout: 20_000 });
  }

  private async usdtJettonWallet(client: TonClient, owner: Address): Promise<Address> {
    if (this.jettonWallet) return this.jettonWallet;
    try {
      const wallet = await client
        .open(JettonMaster.create(Address.parse(USDT_TON_MASTER)))
        .getWalletAddress(owner);
      this.jettonWallet = wallet;
      return wallet;
    } catch (error) {
      throw this.tonFailure(error);
    }
  }

  private async tonTransactions(
    client: TonClient,
    address: Address,
    opts: { limit: number; lt?: string; hash?: string },
  ): Promise<Transaction[]> {
    try {
      return await client.getTransactions(address, opts);
    } catch (error) {
      throw this.tonFailure(error);
    }
  }

  /** В cause не кладём axios-ошибку: в ней заголовок с ключом. */
  private tonFailure(error: unknown): Error {
    const message = error instanceof Error ? error.message : 'request failed';
    this.logger.error(`TON request failed: ${message}`);
    const cause = new Error(message);
    if (error instanceof Error && error.stack) cause.stack = error.stack;
    return new Error('TON API is unavailable', { cause });
  }

  private tonBase(): string {
    const base = this.config.get('USDT_TON_API_URL');
    if (!base) throw new Error('TON API is not configured');
    return base;
  }

  private async loadEvents(address: string, query: Record<string, string>): Promise<unknown> {
    return this.request(this.eventsUrl(this.tonBase(), address, query));
  }

  private eventsUrl(base: string, address: string, query: Record<string, string>): string {
    const url = new URL(`/v2/accounts/${encodeURIComponent(address)}/events`, base);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    return url.toString();
  }

  private async request(url: string): Promise<unknown> {
    const key = this.config.get('USDT_TON_API_KEY');
    const base = this.config.get('USDT_TON_API_URL');
    if (!key || !base) throw new Error('TON API is not configured');

    const headers = { Accept: 'application/json', Authorization: `Bearer ${key}` };

    let res: Response;
    try {
      res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      this.logger.error(`TON ${url} network error`, error);
      throw new Error('TON API is unavailable', { cause: error });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      this.logger.error(`TON ${url} -> ${res.status}: ${text.slice(0, 300)}`);
      throw new Error(`TON API HTTP ${res.status}`);
    }
    return (await res.json()) as unknown;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof QueryFailedError &&
    (error.driverError as { code?: string } | undefined)?.code === PG_UNIQUE_VIOLATION
  );
}

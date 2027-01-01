import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AppConfigService } from '../../config/app-config.service';
import { CallbacksService } from '../callbacks/callbacks.service';
import { InvoiceEntity, InvoiceProvider, InvoiceStatus } from '../database/entities/invoice.entity';
import type { CreatePaymentParams, PaymentProvider } from '../invoices/payment-provider';

type Payment = { invoice_payload: string; total_amount: number; currency: string };
type Update = {
  update_id: number;
  pre_checkout_query?: Payment & { id: string };
  message?: {
    from?: { id: number };
    chat: { id: number };
    text?: string;
    successful_payment?: Payment & { telegram_payment_charge_id: string };
  };
};

@Injectable()
export class StarsService implements PaymentProvider, OnModuleDestroy {
  readonly currency = 'XTR';
  private readonly logger = new Logger(StarsService.name);
  private offset = 0;
  private running?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly config: AppConfigService,
    @InjectRepository(InvoiceEntity) private readonly invoices: Repository<InvoiceEntity>,
    private readonly callbacks: CallbacksService,
  ) {}

  isConfigured() {
    return !!this.config.get('TELEGRAM_STARS_BOT_TOKEN');
  }

  async createPayment({ invoiceId, amount, description }: CreatePaymentParams) {
    if (!Number.isSafeInteger(amount) || amount < 1) {
      throw new BadRequestException('amount must be a positive whole number of Stars');
    }
    const paymentUrl = await this.call<string>('createInvoiceLink', {
      title: 'Оплата заказа',
      description: description || 'Оплата заказа',
      payload: invoiceId,
      currency: this.currency,
      provider_token: '',
      prices: [{ label: 'Заказ', amount }],
    });
    return { paymentUrl, externalId: invoiceId };
  }

  @Interval('telegram-stars', 1000)
  async poll() {
    if (this.stopped || this.running || !this.isConfigured()) return;
    this.running = this.processUpdates();
    try {
      await this.running;
    } catch (error) {
      this.logger.warn(error instanceof Error ? error.message : 'Telegram polling failed');
    } finally {
      this.running = undefined;
    }
  }

  async onModuleDestroy() {
    this.stopped = true;
    await this.running?.catch(() => undefined);
  }

  private async processUpdates() {
    const updates = await this.call<Update[]>('getUpdates', {
      offset: this.offset,
      timeout: 1,
      allowed_updates: ['message', 'pre_checkout_query'],
    });
    // Telegram подтвердил предыдущую пачку. После долгого простоя ID может уменьшиться.
    if (!updates.length) this.offset = 0;
    for (const update of updates) {
      await this.handle(update);
      this.offset = update.update_id + 1;
    }
  }

  private async handle(update: Update) {
    const query = update.pre_checkout_query;
    const receipt = update.message?.successful_payment;
    const payment = query ?? receipt;
    if (!payment) {
      if (update.message?.text === '/paysupport') {
        await this.call('sendMessage', {
          chat_id: update.message.chat.id,
          text: 'Обратитесь в поддержку проекта, где вы создали заказ, и приложите чек Telegram.',
        });
      }
      return;
    }
    const provider = InvoiceProvider.STARS;
    const externalId = payment.invoice_payload;
    const invoice = await this.invoices.findOneBy({ provider, externalId });
    const matches =
      invoice && payment.currency === this.currency && invoice.amount === payment.total_amount;
    if (query) {
      const ok = !!matches && invoice.status === InvoiceStatus.PENDING;
      await this.call('answerPreCheckoutQuery', {
        pre_checkout_query_id: query.id,
        ok,
        ...(!ok && { error_message: 'Счёт недоступен. Создайте новый заказ.' }),
      });
    } else if (receipt) {
      const charge = receipt.telegram_payment_charge_id;
      if (!matches) {
        this.logger.error(`Unmatched Telegram receipt in update ${update.update_id}`);
        return;
      }
      if (await this.callbacks.markPaid(provider, externalId, charge)) return;
      // Повторная доставка того же чека или вторая оплата по общей ссылке.
      if (
        (await this.invoices.findOneByOrFail({ provider, externalId })).telegramChargeId === charge
      )
        return;
      await this.call('refundStarPayment', {
        user_id: update.message?.from?.id,
        telegram_payment_charge_id: charge,
      });
    }
  }

  private async call<T>(method: string, body: Record<string, unknown>): Promise<T> {
    const token = this.config.get('TELEGRAM_STARS_BOT_TOKEN');
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(6000),
    });
    const data = (await response.json()) as { ok: boolean; result: T; description?: string };
    if (!data.ok || !response.ok) {
      // Терминальные ответы: повтор не изменит результат.
      if (
        response.status === 400 &&
        ((method === 'answerPreCheckoutQuery' && data.description?.includes('query is too old')) ||
          (method === 'refundStarPayment' && data.description?.includes('CHARGE_ALREADY_REFUNDED')))
      )
        return data.result;
      throw new BadGatewayException(`Telegram ${method} failed (HTTP ${response.status})`);
    }
    return data.result;
  }
}

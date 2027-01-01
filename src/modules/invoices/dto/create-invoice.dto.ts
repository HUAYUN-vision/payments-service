import {
  IsEnum,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import {
  InvoiceProvider,
  UsdtNetwork,
  type InvoiceMetadata,
} from '../../database/entities/invoice.entity';

const urlOptions = { require_tld: false, protocols: ['http', 'https'], require_protocol: true };

export class CreateInvoiceDto {
  /**
   * ID заказа в вашем проекте — ключ идемпотентности.
   * Повторный запрос с тем же orderId вернёт уже созданный инвойс (200) вместо нового.
   * @example "order-42"
   */
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  orderId?: string;

  /** Платёжная система */
  @IsEnum(InvoiceProvider)
  provider: InvoiceProvider;

  /**
   * Сумма в основных единицах валюты, до 2 знаков после запятой.
   * Валюта определяется провайдером: yookassa — RUB, wechat — CNY, usdt — USDT, stars — целое число XTR.
   * @example 199.9
   */
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @IsInt({
    validateIf: (dto: CreateInvoiceDto) => dto.provider === InvoiceProvider.STARS,
    message: 'amount must be a whole number of Stars',
  })
  @Min(0.01)
  @Max(999_999_999)
  amount: number;

  /**
   * Сеть USDT. Обязательна только при provider=usdt.
   * @example "ton"
   */
  @ValidateIf((o: CreateInvoiceDto) => o.provider === InvoiceProvider.USDT)
  @IsEnum(UsdtNetwork)
  network?: UsdtNetwork;

  /**
   * Назначение платежа (видит плательщик)
   * @example "Подписка на месяц"
   */
  @IsOptional()
  @IsString()
  @MaxLength(127)
  description?: string;

  /**
   * Куда отправить POST-уведомление при оплате / отмене
   * @example "https://my-shop.example.com/payments/callback"
   */
  @IsUrl(urlOptions)
  @MaxLength(2048)
  callbackUrl: string;

  /**
   * Куда перенаправить пользователя после оплаты.
   * Обязателен для yookassa, для wechat игнорируется.
   * @example "https://my-shop.example.com/thanks"
   */
  @ValidateIf(
    (o: CreateInvoiceDto) => o.provider === InvoiceProvider.YOOKASSA || o.returnUrl != null,
  )
  @IsUrl({ ...urlOptions, protocols: ['http', 'https', 'tg'] })
  @MaxLength(2048)
  returnUrl?: string;

  /**
   * Произвольные данные клиента — возвращаются в GET и в уведомлении.
   * @example { "orderId": "42", "userId": "u_1" }
   */
  @IsOptional()
  @IsObject()
  metadata?: InvoiceMetadata;
}

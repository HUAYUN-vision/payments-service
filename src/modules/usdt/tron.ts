import { microToDecimal } from './amount';
import { USDT_TRON_CONTRACT } from './contracts';

/** SLIP-44 TRON. В Trust Wallet актив — `c195_t<контракт>`. */
const TRON_COIN = 195;

/**
 * Перевод официального USDT (TRC-20): токен и сумма в десятичных USDT.
 * Deeplink TronLink требует адрес отправителя, поэтому его здесь нет.
 * Адрес для копирования остаётся в payAddress.
 * https://developer.trustwallet.com/developer/develop-for-trust/deeplinking
 */
export function tronPaymentUrl(address: string, micro: bigint): string {
  const params = new URLSearchParams({
    asset: `c${TRON_COIN}_t${USDT_TRON_CONTRACT}`,
    address,
    amount: microToDecimal(micro),
  });
  return `https://link.trustwallet.com/send?${params.toString()}`;
}

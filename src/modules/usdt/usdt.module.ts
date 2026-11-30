import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CallbacksModule } from '../callbacks/callbacks.module';
import { InvoiceEntity } from '../database/entities/invoice.entity';
import { UsdtCursorEntity } from '../database/entities/usdt-cursor.entity';
import { UsdtEthereumListener } from './eth-listener.service';
import { UsdtTonListener } from './ton-listener.service';
import { UsdtTronListener } from './tron-listener.service';
import { UsdtService } from './usdt.service';
import { UsdtWalletService } from './usdt-wallet.service';

@Module({
  imports: [TypeOrmModule.forFeature([InvoiceEntity, UsdtCursorEntity]), CallbacksModule],
  providers: [
    UsdtWalletService,
    UsdtTonListener,
    UsdtEthereumListener,
    UsdtTronListener,
    UsdtService,
  ],
  exports: [
    UsdtWalletService,
    UsdtService,
    UsdtTonListener,
    UsdtEthereumListener,
    UsdtTronListener,
  ],
})
export class UsdtModule {}

import { StarsService } from '../stars/stars.service';
import { CallbacksModule } from '../callbacks/callbacks.module';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InvoiceEntity } from '../database/entities/invoice.entity';
import { UsdtModule } from '../usdt/usdt.module';
import { WechatModule } from '../wechat/wechat.module';
import { YookassaModule } from '../yookassa/yookassa.module';
import { InvoicesController } from './invoices.controller';
import { InvoicesService } from './invoices.service';

@Module({
  imports: [
    CallbacksModule,
    TypeOrmModule.forFeature([InvoiceEntity]),
    YookassaModule,
    WechatModule,
    UsdtModule,
  ],
  controllers: [InvoicesController],
  providers: [StarsService, InvoicesService],
})
export class InvoicesModule {}

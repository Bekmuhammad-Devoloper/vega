import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '@/prisma/prisma.service';
import { TelegramBotService } from '../telegram-bot/telegram-bot.service';
import { WalletService } from './wallet.service';

/// Admin bot kanalidagi "Tasdiqlash / Rad etish" tugmalari (hamyon to'ldirish).
/// Bot callback -> 'topup-callback' hodisa -> shu listener hamyonga kredit qiladi.
interface TopupCallback {
  action: 'approve' | 'reject';
  invoiceId: string;
  ctx?: {
    from?: { username?: string; first_name?: string };
    callbackQuery?: { message?: { caption?: string } };
    editMessageCaption?: (opts: {
      caption: string;
      parse_mode?: string;
    }) => Promise<unknown>;
    editMessageReplyMarkup?: () => Promise<unknown>;
  };
}

function money(n: number): string {
  return n.toLocaleString('ru-RU').replace(/,/g, ' ');
}

/** Telegram HTML parse_mode uchun matnni xavfsiz qiladi. */
function esc(s: string): string {
  return (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

@Injectable()
export class WalletTopupListener implements OnModuleInit {
  private readonly logger = new Logger(WalletTopupListener.name);

  constructor(
    private readonly bot: TelegramBotService,
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
    private readonly wallet: WalletService,
  ) {}

  onModuleInit(): void {
    this.bot.setCallbackEmitter(this.events);
    this.events.on('topup-callback', async (p: TopupCallback) => {
      try {
        await this.handle(p);
      } catch (err) {
        this.logger.error(`Topup callback failed: ${(err as Error).message}`);
      }
    });
  }

  private async handle({ action, invoiceId, ctx }: TopupCallback): Promise<void> {
    let ok = false;
    let errMsg = '';
    try {
      if (action === 'approve') {
        const r = await this.wallet.approveTopup(invoiceId);
        const t = await this.prisma.tenant.findUnique({
          where: { id: r.tenantId },
          select: { ownerTelegramId: true },
        });
        if (t?.ownerTelegramId) {
          await this.bot.sendDirectMessage(
            t.ownerTelegramId,
            `✅ <b>Hamyoningiz to'ldirildi!</b>\n\n` +
              `💵 +${money(r.amount)} so'm\n` +
              `💼 Yangi balans: <b>${money(r.balance)} so'm</b>\n\n` +
              `Endi mijozlarga raqam sota olasiz.`,
          );
        }
      } else {
        const r = await this.wallet.rejectTopup(invoiceId, 'Kanaldan rad etildi');
        const t = await this.prisma.tenant.findUnique({
          where: { id: r.tenantId },
          select: { ownerTelegramId: true },
        });
        if (t?.ownerTelegramId) {
          await this.bot.sendDirectMessage(
            t.ownerTelegramId,
            `❌ <b>To'ldirish rad etildi.</b>\n\n` +
              `${money(r.amount)} so'm — chek tasdiqlanmadi. ` +
              `Iltimos, to'lovni tekshiring yoki support bilan bog'laning.`,
          );
        }
      }
      ok = true;
    } catch (err) {
      errMsg = (err as Error).message;
      this.logger.warn(`Topup ${action} ${invoiceId}: ${errMsg}`);
    }

    // Kanaldagi xabar captionini natija bilan belgilash (HTML rejimida).
    // Caption, xato matni va ism ESCAPE qilinadi: "Platforma balansi yetarli
    // emas: 0 < 50 000" dagi `<` HTML'ni buzib, tahrirni jim yiqitardi.
    const by = ctx?.from?.username
      ? `@${ctx.from.username}`
      : (ctx?.from?.first_name ?? '');
    const byPart = by ? ` — ${esc(by)}` : '';
    const cap = esc(
      (ctx?.callbackQuery?.message?.caption ?? '').replace(/\n\n⚠️ [^\n]*$/, ''),
    );
    const logEditFail = (e: unknown) =>
      this.logger.warn(`Topup ${invoiceId}: xabar tahrirlanmadi: ${(e as Error).message}`);
    if (ok) {
      // Muvaffaqiyat — yakuniy holat, tugmalarni olib tashlaymiz
      const label = action === 'approve' ? '✅ TASDIQLANDI' : '❌ RAD ETILDI';
      await ctx
        ?.editMessageCaption?.({
          caption: `${cap}\n\n<b>${label}</b>${byPart}`,
          parse_mode: 'HTML',
        })
        .catch(logEditFail);
      // Alohida — caption tahriri yiqilsa ham tugmalar qolib ketmasin
      await ctx?.editMessageReplyMarkup?.().catch(() => undefined);
    } else {
      // Xato (masalan platforma balansi yetmadi) — tugmalar qoladi, qayta urinsin
      await ctx
        ?.editMessageCaption?.({
          caption: `${cap}\n\n⚠️ <b>${esc(errMsg || 'Xatolik')}</b>`,
          parse_mode: 'HTML',
        })
        .catch(logEditFail);
    }
  }
}

import { TenantBotService } from './tenant-bot.service';

/**
 * Kanalga ketadigan xabarlar jim yo'qolmasligi kerak:
 *  - balans to'ldirish tasdig'i natijasi (ayniqsa xato sababi) kanaldagi
 *    xabarda HAR DOIM ko'rinishi kerak — "<" kabi belgilar HTML'ni buzmasin;
 *  - sotuv e'loni xaridor tugmasini Telegram rad etsa ham joylanishi kerak.
 */

/** Telegram HTML'ida faqat biz qo'ygan teglar qolishi kerak — boshqa "<" yo'q. */
function hasRawAngle(html: string): boolean {
  return /<|>/.test(html.replace(/<\/?b>/g, ''));
}

function makeSvc(prisma: unknown, bot: unknown = { api: {} }): TenantBotService {
  return new TenantBotService(
    prisma as never,
    {} as never,
    { bot } as never,
    { touch: async () => undefined } as never,
    { get: () => '' } as never,
  );
}

function makeCtx(opts: { captionFails?: boolean } = {}) {
  const captions: string[] = [];
  let markupRemoved = false;
  const ctx = {
    from: { first_name: 'Ali <admin> & Co' },
    callbackQuery: {
      message: { caption: "Balans to'ldirish so'rovi\n\nMijoz: Tom & Jerry" },
    },
    editMessageCaption: async (o: { caption: string }) => {
      if (opts.captionFails) throw new Error("Bad Request: can't parse entities");
      captions.push(o.caption);
      return true;
    },
    editMessageReplyMarkup: async () => {
      markupRemoved = true;
      return true;
    },
    answerCallbackQuery: async () => true,
  };
  return { ctx, captions, wasMarkupRemoved: () => markupRemoved };
}

function topupPrisma(walletBalance: number) {
  const topup = {
    id: 'tp1',
    status: 'PENDING',
    amount: 50000,
    tenantId: 't1',
    userId: 'u1',
    receiptUrl: null,
  };
  const tx = {
    balanceTopup: { updateMany: async () => ({ count: 1 }) },
    tenant: {
      findUnique: async () => ({ walletBalance }),
      update: async () => ({ walletBalance: walletBalance - 50000 }),
    },
    walletTransaction: { create: async () => ({}) },
    user: { update: async () => ({ telegramId: null, balance: 50000 }) },
  };
  return {
    balanceTopup: { findUnique: async () => topup },
    tenant: { findUnique: async () => ({ botToken: null }) },
    $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
  };
}

describe("Balans to'ldirish — kanaldagi tasdiqlash natijasi", () => {
  it('hamyon yetmasa sabab kanalda ko\'rinadi ("<" HTML\'ni buzmaydi)', async () => {
    const svc = makeSvc(topupPrisma(0));
    const { ctx, captions } = makeCtx();

    await svc.handleBalanceTopupCallback('approve', 'tp1', ctx as never);

    expect(captions).toHaveLength(1);
    expect(captions[0]).toContain("Hamyoningizda mablag' yetarli emas");
    expect(captions[0]).toContain('&lt;');
    expect(captions[0]).toContain('Tom &amp; Jerry');
    expect(hasRawAngle(captions[0])).toBe(false);
  });

  it('qayta bosilganda eski ⚠️ qatori ustma-ust yig\'ilmaydi', async () => {
    const svc = makeSvc(topupPrisma(0));
    const { ctx, captions } = makeCtx();
    ctx.callbackQuery.message.caption += "\n\n⚠️ Hamyoningizda mablag' yetarli emas: eski";

    await svc.handleBalanceTopupCallback('approve', 'tp1', ctx as never);

    expect(captions[0].match(/⚠️/g)).toHaveLength(1);
    expect(captions[0]).not.toContain('eski');
  });

  it('tasdiqlanganda yozuv chiqadi, ism escape qilinadi, tugmalar olinadi', async () => {
    const svc = makeSvc(topupPrisma(100000));
    const { ctx, captions, wasMarkupRemoved } = makeCtx();

    await svc.handleBalanceTopupCallback('approve', 'tp1', ctx as never);

    expect(captions[0]).toContain("TO'LDIRISH TASDIQLANDI");
    expect(captions[0]).toContain('Ali &lt;admin&gt; &amp; Co');
    expect(hasRawAngle(captions[0])).toBe(false);
    expect(wasMarkupRemoved()).toBe(true);
  });

  it('caption tahriri yiqilsa ham tasdiqlangan xabardan tugmalar olinadi', async () => {
    const svc = makeSvc(topupPrisma(100000));
    const { ctx, wasMarkupRemoved } = makeCtx({ captionFails: true });

    await svc.handleBalanceTopupCallback('approve', 'tp1', ctx as never);

    expect(wasMarkupRemoved()).toBe(true);
  });
});

describe("Sotuv e'loni — xaridor tugmasi rad etilsa", () => {
  const tenantPrisma = {
    tenant: {
      findUnique: async () => ({
        reviewsEnabled: true,
        reviewsChannelId: '-1001234567890',
        botToken: 'tenant-token',
        botUsername: 'myshopbot',
        shopName: 'Vega',
        slug: 'vega',
        totalOrders: 5,
        channelSalesBonus: 0,
      }),
    },
  };
  const review = {
    type: 'NUMBER' as const,
    orderNumber: 'V1',
    price: 19000,
    phone: '+998901234567',
    serviceName: 'Telegram',
    countryName: "O'zbekiston",
    countryFlag: '🇺🇿',
    buyerUsername: null,
    buyerTelegramId: BigInt(777000111),
  };

  it("e'lon tugmasiz qayta yuboriladi (jim yo'qolmaydi)", async () => {
    const sent: string[] = [];
    let attempts = 0;
    const bot = {
      api: {
        sendMessage: async (_c: unknown, _t: string, o: { reply_markup?: unknown }) => {
          attempts++;
          const markup = JSON.stringify(o.reply_markup ?? {});
          if (markup.includes('tg://user')) {
            throw new Error('Bad Request: BUTTON_USER_PRIVACY_RESTRICTED');
          }
          sent.push(markup);
          return { message_id: 1 };
        },
      },
    };
    const svc = makeSvc(tenantPrisma, bot);

    await svc.sendSaleReview('t1', review);

    expect(attempts).toBe(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain('Raqam egasi');
    expect(sent[0]).toContain('botimiz');
  });

  it('tugma qabul qilinsa — bitta urinish, tugma joyida', async () => {
    const sent: string[] = [];
    const bot = {
      api: {
        sendMessage: async (_c: unknown, _t: string, o: { reply_markup?: unknown }) => {
          sent.push(JSON.stringify(o.reply_markup ?? {}));
          return { message_id: 1 };
        },
      },
    };
    const svc = makeSvc(tenantPrisma, bot);

    await svc.sendSaleReview('t1', review);

    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('Raqam egasi');
  });
});

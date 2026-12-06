import { Controller, ForbiddenException, Get, Header, HttpCode, Logger, Post, Query, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { z } from 'zod';
import { Public } from '../common/auth/decorators.js';
import { WhatsappClient } from './whatsapp.client.js';
import { WhatsappOtpService, type InboundMessage } from './whatsapp-otp.service.js';

const MINUTE = 60_000;

/** Only the fields we read from Meta's webhook payload; anything else is ignored. */
const webhookSchema = z.object({
  object: z.string().optional(),
  entry: z
    .array(
      z.object({
        changes: z
          .array(
            z.object({
              field: z.string().optional(),
              value: z
                .object({
                  metadata: z.object({ phone_number_id: z.string().optional() }).optional(),
                  messages: z
                    .array(
                      z.object({
                        id: z.string().min(1).max(160),
                        from: z.string().regex(/^\d{6,20}$/),
                        type: z.string().optional(),
                        text: z.object({ body: z.string().max(4096) }).optional(),
                      }),
                    )
                    .max(100)
                    .optional(),
                })
                .optional(),
            }),
          )
          .max(100)
          .optional(),
      }),
    )
    .max(100)
    .optional(),
});

type RawBodyRequest = Request & { rawBody?: Buffer };

/**
 * WhatsApp webhook (public: Meta calls it).
 *  - GET  /whatsapp/webhook   Meta's subscription handshake (verify token).
 *  - POST /whatsapp/webhook   inbound messages; rejected unless X-Hub-Signature-256 is valid.
 */
@Controller('whatsapp')
export class WhatsappController {
  private readonly logger = new Logger('WhatsApp');

  constructor(
    private readonly whatsapp: WhatsappClient,
    private readonly otp: WhatsappOtpService,
  ) {}

  @Public()
  @Throttle({ default: { limit: 10, ttl: MINUTE } })
  @Get('webhook')
  @Header('Content-Type', 'text/plain; charset=utf-8')
  verify(@Query('hub.mode') mode: unknown, @Query('hub.verify_token') token: unknown, @Query('hub.challenge') challenge: unknown) {
    if (!this.whatsapp.verifySubscription(mode, token)) throw new ForbiddenException();
    // Echo only what a Meta challenge looks like (no reflected content).
    if (typeof challenge !== 'string' || !/^[\w-]{1,100}$/.test(challenge)) throw new ForbiddenException();
    return challenge;
  }

  @Public()
  @Throttle({ default: { limit: 600, ttl: MINUTE } })
  @Post('webhook')
  @HttpCode(200)
  receive(@Req() req: RawBodyRequest) {
    if (!this.whatsapp.verifySignature(req.rawBody, req.headers['x-hub-signature-256'])) {
      throw new ForbiddenException();
    }
    const parsed = webhookSchema.safeParse(req.body);
    if (!parsed.success) return { ok: true }; // signed by Meta but not a shape we handle

    const messages: InboundMessage[] = [];
    for (const entry of parsed.data.entry ?? []) {
      for (const change of entry.changes ?? []) {
        if (!this.whatsapp.isOurNumber(change.value?.metadata?.phone_number_id)) continue;
        for (const m of change.value?.messages ?? []) {
          messages.push({ id: m.id, sender: m.from, text: m.type === 'text' ? (m.text?.body ?? '') : '' });
        }
      }
    }
    // Answer Meta at once (it retries slow webhooks); replies go out in the background.
    void (async () => {
      for (const m of messages) {
        await this.otp.handleAndReply(m).catch((error: unknown) => {
          this.logger.error(`Inbound message failed: ${error instanceof Error ? error.message : 'error'}`);
        });
      }
    })();
    return { ok: true };
  }
}

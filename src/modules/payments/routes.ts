import { z } from 'zod';
import type { Config } from '../../config.ts';
import { AppError } from '../../platform/errors.ts';
import type { App } from '../../platform/http.ts';
import type { Payments } from './service.ts';
import { verify } from './signature.ts';

// Preserve opaque IDs exactly, but reject blank strings and PostgreSQL-incompatible NULs.
const field = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0 && !value.includes('\0'));
const envelope = z.object({ id: field.max(200), type: field });
const succeeded = envelope.extend({
  data: z.object({ order_id: field.max(100), amount: z.number().positive().max(1e7) }),
});

export function paymentRoutes(parent: App, payments: Payments, config: Config) {
  // Its own scope: here, and only here, the body stays as the exact bytes that were signed.
  parent.register(async (app: App) => {
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

    app.post(
      '/api/payments/webhook',
      {
        // The schema below is for the docs. The body is still raw bytes here, and is checked after its signature.
        validatorCompiler: () => (data) => ({ value: data }),
        schema: {
          tags: ['payments'],
          summary: 'Signed events from the payment provider',
          description:
            'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. ' +
            'Body `{"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}`. ' +
            'The timestamp must be within 300 seconds and the numeric amount must equal the order total in rupees. ' +
            'An identical retry returns 200 with `duplicate: true`. Reusing the ID with different bytes returns 409. ' +
            'Payment unlocks restaurant acceptance and leaves the order PLACED. Late payments on cancelled orders are marked REFUND_DUE.',
          headers: z.object({ 'x-signature': z.string() }),
          body: succeeded,
          response: { 200: z.object({ received: z.boolean(), duplicate: z.boolean() }) },
        },
      },
      async (req) => {
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const header = req.headers['x-signature'];
        const verdict = verify(
          config.PAYMENT_WEBHOOK_SECRET,
          Array.isArray(header) ? header[0] : header,
          raw,
        );
        if (verdict !== 'ok') {
          req.log.warn({ verdict, request_id: req.id }, 'webhook refused');
          throw new AppError(401, 'BAD_SIGNATURE', 'The webhook signature is missing, wrong or too old');
        }

        let json: unknown;
        try {
          json = JSON.parse(raw.toString('utf8'));
        } catch {
          throw new AppError(400, 'INVALID_JSON', 'The body is not valid JSON');
        }
        const kind = envelope.safeParse(json);
        // Providers send many event types. Saying 200 to the ones we ignore stops them retrying for days.
        if (kind.success && kind.data.type !== 'payment.succeeded')
          return { received: true, duplicate: false };
        const event = succeeded.safeParse(json);
        if (!event.success) {
          const details = event.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
          throw new AppError(400, 'VALIDATION_FAILED', 'The event is not valid', details);
        }
        return { received: true, ...(await payments.paymentSucceeded(event.data, raw)) };
      },
    );
  });
}

import { z } from 'zod';
import { currentUser, type Guard } from '../../platform/auth.ts';
import type { App } from '../../platform/http.ts';
import type { RateLimiter } from '../../platform/rate-limit.ts';
import { STATUSES } from '../orders/transitions.ts';
import { DELAY_REASONS } from './delay.ts';
import type { Support } from './service.ts';
import { TOOL_NAMES } from './tools.ts';

export function supportRoutes(app: App, support: Support, guard: Guard, limiter: RateLimiter) {
  app.post(
    '/api/support/ask',
    {
      onRequest: [
        guard('customer', 'admin'),
        (req, reply) => limiter.check(reply, 'support', currentUser(req).id),
      ],
      schema: {
        tags: ['support'],
        summary: 'Ask where an order is, or why it is late',
        description:
          'Answers are built from the order itself. A language model, when configured, only picks which tool fits ' +
          'the question. Without `order_id`, your current order is used.',
        security: [{ bearer: [] }],
        body: z.object({
          question: z.string().trim().min(1).max(1000),
          order_id: z
            .string()
            .trim()
            .min(1)
            .max(100)
            .refine((id) => !id.includes('\0'))
            .optional(),
        }),
        response: {
          200: z.object({
            answer: z.string(),
            order_id: z.string().nullable(),
            status: z.enum(STATUSES).nullable(),
            eta_seconds: z.number().nullable(),
            late: z.boolean().nullable(),
            delay_reason: z.enum(DELAY_REASONS).nullable(),
            tools_used: z.array(z.enum(TOOL_NAMES)),
            source: z.enum(['model', 'template']),
          }),
        },
      },
    },
    (req) => support.ask(currentUser(req), req.body.question, req.body.order_id),
  );
}

import type { Ctx } from '../../platform/context.ts';
import type { User } from '../identity/tokens.ts';
import type { Orders } from '../orders/service.ts';
import { isFinal, type Status } from '../orders/transitions.ts';
import type { DelayReason } from './delay.ts';
import type { OrderTools, ToolName, Tools } from './tools.ts';
import { askModel, guessIntent, type Intent } from './understand.ts';

export interface Answer {
  answer: string;
  order_id: string | null;
  status: Status | null;
  eta_seconds: number | null;
  late: boolean | null;
  delay_reason: DelayReason | null;
  tools_used: ToolName[];
  source: 'model' | 'template';
}

const minutes = (seconds: number) => {
  const m = Math.max(1, Math.round(seconds / 60));
  return m === 1 ? 'a minute' : `${m} minutes`;
};
const distance = (m: number) => (m < 950 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`);

const BECAUSE: Record<DelayReason, string> = {
  PAYMENT_PENDING: 'We are still waiting for the payment to be confirmed.',
  RESTAURANT_SLOW_TO_ACCEPT: 'The wait for restaurant acceptance exceeded three minutes.',
  KITCHEN_DELAY: 'The kitchen needed more time than planned.',
  NO_RIDER_AVAILABLE: 'There was a wait for rider assignment after the food was ready.',
  OFFERS_UNANSWERED: 'At least one rider offer expired or was declined.',
  RIDER_SLOW_TO_PICKUP: 'Pickup took longer than expected after assignment.',
  RIDER_OFFLINE: 'We have not heard from the rider for a while.',
  SLOW_TRIP: 'The trip exceeded the expected travel time.',
  UNDETERMINED: 'The timeline does not show a clear cause yet.',
  ON_TIME: '',
};

type Facts = {
  timeline: ReturnType<OrderTools['get_order_timeline']>;
  order: Awaited<ReturnType<OrderTools['get_order']>>;
  tracking: Awaited<ReturnType<OrderTools['get_tracking']>>;
  delay: Awaited<ReturnType<OrderTools['get_delay_reason']>>;
};

function whereIsIt({ order, tracking, timeline }: Facts): string {
  const away = tracking.rider_distance_m === null ? null : distance(tracking.rider_distance_m);
  switch (order.status) {
    case 'PLACED':
      return order.payment_status === 'PENDING'
        ? 'We have your order, but the payment has not been confirmed yet.'
        : 'Your order is paid and waiting for the restaurant to accept it.';
    case 'ACCEPTED':
      return 'The restaurant is preparing your order.';
    case 'READY':
      if (!tracking.rider_assigned) return 'Your food is ready and we are finding a rider for it.';
      return away
        ? `Your food is ready, and your rider is about ${away} from the restaurant.`
        : 'Your food is ready and a rider is assigned. Live location is unavailable.';
    case 'PICKED_UP':
      return away
        ? `Your rider has your food and is about ${away} from you.`
        : 'Your rider has your food. Live location is unavailable.';
    case 'DELIVERED': {
      const at = order.delivered_at ?? timeline.find((e) => e.event === 'DELIVERED')?.at;
      if (!at) return 'Your order was delivered.';
      const age = (Date.now() - Date.parse(at)) / 1000;
      return age < 60
        ? 'Your order was delivered just now.'
        : `Your order was delivered ${minutes(age)} ago.`;
    }
    case 'CANCELLED':
      return order.payment_status === 'REFUND_DUE'
        ? 'This order was cancelled, and your payment is marked for a refund.'
        : 'This order was cancelled. No payment is confirmed.';
  }
}

function write(intent: Intent, facts: Facts): string {
  const { order, tracking, delay } = facts;
  const parts = [whereIsIt(facts)];
  const over = isFinal(order.status);

  if (!over && order.payment_status === 'PAID' && tracking.eta_seconds !== null) {
    parts.push(`It should reach you in about ${minutes(tracking.eta_seconds)}.`);
  }
  if (order.status !== 'CANCELLED' && order.payment_status === 'PAID') {
    if (delay.late) {
      parts.push(
        `${over ? 'It arrived' : 'The estimated arrival is'} about ${minutes(delay.late_by_seconds)} later than we promised. ${BECAUSE[delay.reason]}`,
      );
    } else if (intent === 'why_late') {
      parts.push(
        `${over ? 'It arrived within' : 'It is still on track for'} the time we promised. ${BECAUSE[delay.reason]}`,
      );
    }
  }
  if (intent === 'change' && !over) {
    parts.push(
      order.status === 'PLACED' || order.status === 'ACCEPTED'
        ? 'You can still cancel it yourself from the order page. If you have paid, the payment will be marked for a refund.'
        : 'It can no longer be cancelled from the app because the food is already cooked. Please contact the restaurant.',
    );
  }
  return `${parts.map((p) => p.trim()).join(' ')} (Status: ${order.status})`;
}

export function createSupport({ config, log }: Ctx, orders: Orders, tools: Tools) {
  const plain = (answer: string, source: Answer['source']): Answer => ({
    answer,
    order_id: null,
    status: null,
    eta_seconds: null,
    late: null,
    delay_reason: null,
    tools_used: [],
    source,
  });

  async function understand(question: string): Promise<{ intent: Intent; source: Answer['source'] }> {
    try {
      const intent = await askModel(config, question);
      if (intent) return { intent, source: 'model' };
      if (config.AI_API_KEY) log.warn('AI provider did not pick one of our tools, using rules');
    } catch (err) {
      // Only the message, such as "AI provider answered 401". Never the request, which carries the key.
      log.warn({ reason: (err as Error).message }, 'AI provider unavailable, using rules');
    }
    return { intent: guessIntent(question), source: 'template' };
  }

  async function ask(user: User, question: string, orderId?: string): Promise<Answer> {
    const pattern = /\bord_[a-z0-9_-]+/gi;
    const ids = new Set(question.match(pattern)?.map((id) => id.toLowerCase()));
    if (orderId) ids.add(orderId);
    if (ids.size > 1) return plain('Please ask about one order at a time.', 'template');
    let id = ids.values().next().value;
    const { intent, source } = await understand(question.replace(pattern, '[order]'));
    if (intent === 'other') {
      return plain(
        'I can tell you where your order is, when it will arrive, and why it is late. Which would you like?',
        source,
      );
    }
    if (!id) {
      if (user.role === 'admin') return plain('Please specify the order ID.', source);
      const live = await orders.list(user, 11, true);
      if (live.length > 1) {
        const lines = live
          .slice(0, 10)
          .map((o) => `${o.id} (${o.status})`)
          .join(', ');
        return plain(`Your recent active orders include ${lines}. Which one do you mean?`, source);
      }
      id = live[0]?.id ?? (await orders.list(user, 1, false))[0]?.id;
      if (!id) return plain('I cannot find any orders on your account yet.', source);
    }

    const bound = await tools(user, id);
    const order = bound.get_order();
    const timeline = bound.get_order_timeline();
    const [tracking, delay] = await Promise.all([bound.get_tracking(), bound.get_delay_reason()]);
    return {
      answer: write(intent, { order, tracking, delay, timeline }),
      order_id: order.id,
      status: order.status,
      eta_seconds: tracking.eta_seconds,
      late: delay.late,
      delay_reason: order.status === 'CANCELLED' ? null : delay.reason,
      tools_used: bound.used,
      source,
    };
  }

  return { ask };
}

export type Support = ReturnType<typeof createSupport>;

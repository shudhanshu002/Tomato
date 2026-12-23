import type { Ctx } from '../../platform/context.ts';
import type { User } from '../identity/tokens.ts';
import type { Orders } from '../orders/service.ts';
import { isFinal, type Status } from '../orders/transitions.ts';
import type { DelayReason } from './delay.ts';
import type { ToolName, Tools } from './tools.ts';
import { askModel, guessIntent, type Intent } from './understand.ts';

export interface Answer {
  answer: string;
  order_id: string | null;
  status: Status | null;
  eta_seconds: number | null;
  late: boolean | null;
  delay_reason: DelayReason | null;
  tools_used: ToolName[];
  source: 'model' | 'rules';
}

const minutes = (seconds: number) => {
  const m = Math.max(1, Math.round(seconds / 60));
  return m === 1 ? 'a minute' : `${m} minutes`;
};
const distance = (m: number) =>
  m < 950 ? `${Math.max(50, Math.round(m / 50) * 50)} m` : `${(m / 1000).toFixed(1)} km`;

const BECAUSE: Record<DelayReason, string> = {
  PAYMENT_PENDING: 'We are still waiting for the payment to be confirmed.',
  RESTAURANT_SLOW_TO_ACCEPT: 'The restaurant took longer than usual to accept it.',
  KITCHEN_DELAY: 'The kitchen needed more time than planned.',
  NO_RIDER_AVAILABLE: 'The food is ready, but no rider nearby has been free to collect it.',
  OFFERS_UNANSWERED: 'We asked nearby riders, and it took more than one try to find someone.',
  RIDER_SLOW_TO_PICKUP: 'The rider took longer than expected to reach the restaurant.',
  RIDER_OFFLINE: 'We lost contact with the rider for a while, and our team has been alerted.',
  SLOW_TRIP: 'The ride is taking longer than expected.',
  ON_TIME: '',
};

type Facts = {
  order: Awaited<ReturnType<Tools['get_order']>>;
  tracking: Awaited<ReturnType<Tools['get_tracking']>>;
  delay: Awaited<ReturnType<Tools['get_delay_reason']>>;
};

function whereIsIt({ order, tracking }: Facts): string {
  const away = tracking.rider_distance_m === null ? null : distance(tracking.rider_distance_m);
  switch (order.status) {
    case 'PLACED':
      return order.payment_status === 'PENDING'
        ? 'We have your order, but the payment has not been confirmed yet, so the restaurant has not started.'
        : 'Your order is paid and waiting for the restaurant to accept it.';
    case 'ACCEPTED':
      return 'The restaurant is preparing your order.';
    case 'READY':
      if (!tracking.rider_assigned) return 'Your food is ready and we are finding a rider for it.';
      return away
        ? `Your food is ready, and your rider is about ${away} from the restaurant.`
        : 'Your food is ready and a rider is on the way to collect it.';
    case 'PICKED_UP':
      return away
        ? `Your rider has your food and is about ${away} from you.`
        : 'Your rider has your food and is on the way.';
    case 'DELIVERED':
      return `Your order was delivered ${minutes((Date.now() - Date.parse(order.delivered_at!)) / 1000)} ago.`;
    case 'CANCELLED':
      return order.payment_status === 'REFUND_DUE'
        ? 'This order was cancelled, and your payment is marked for a refund.'
        : 'This order was cancelled. You were not charged.';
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
        `${over ? 'It arrived' : 'It is running'} about ${minutes(delay.late_by_seconds)} later than we promised. ${BECAUSE[delay.reason]}`,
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
        ? 'You can still cancel it yourself from the order page. If you have paid, the money is refunded.'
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
    } catch (err) {
      log.warn({ err }, 'AI provider unavailable, using rules');
    }
    return { intent: guessIntent(question), source: 'rules' };
  }

  async function ask(user: User, question: string, orderId?: string): Promise<Answer> {
    const { intent, source } = await understand(question);
    let id = orderId ?? /\bord_[0-9a-z]{20}\b/.exec(question)?.[0];

    if (!id && intent === 'other') {
      return plain(
        'I can tell you where your order is, when it will arrive, and why it is late. Which would you like?',
        source,
      );
    }
    if (!id) {
      const recent = await orders.list(user, 10, false);
      const live = recent.filter((o) => !isFinal(o.status));
      if (live.length > 1) {
        const lines = live.map((o) => `${o.id} (${o.status})`).join(', ');
        return plain(`You have ${live.length} orders on the go: ${lines}. Which one do you mean?`, source);
      }
      id = (live[0] ?? recent[0])?.id;
      if (!id) return plain('I cannot find any orders on your account yet.', source);
    }

    const [order, tracking, delay] = await Promise.all([
      tools.get_order(user, id),
      tools.get_tracking(user, id),
      tools.get_delay_reason(user, id),
    ]);
    return {
      answer: write(intent, { order, tracking, delay }),
      order_id: order.id,
      status: order.status,
      eta_seconds: tracking.eta_seconds,
      late: delay.late,
      delay_reason: order.status === 'CANCELLED' ? null : delay.reason,
      tools_used: ['get_order', 'get_tracking', 'get_delay_reason'],
      source,
    };
  }

  return { ask };
}

export type Support = ReturnType<typeof createSupport>;

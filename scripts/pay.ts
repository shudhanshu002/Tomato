import { sign } from '../src/modules/payments/signature.ts';

/*
 * Plays the payment provider for one order, for testing by hand:
 *
 *   npm run pay -- ord_... 240
 *   npm run pay -- ord_... 240 https://your-app.example.com
 */
const [orderId, amount, base = 'http://localhost:3000'] = process.argv.slice(2);
if (!orderId || !Number(amount)) {
  console.error('Usage: npm run pay -- <order id> <total> [url]');
  process.exit(2);
}
const raw = JSON.stringify({
  id: `evt_manual_${Date.now()}`,
  type: 'payment.succeeded',
  data: { order_id: orderId, amount: Number(amount) },
});
const res = await fetch(`${base.replace(/\/$/, '')}/api/payments/webhook`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-signature': sign(process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test', raw),
  },
  body: raw,
});
console.log(res.status, await res.text());
process.exitCode = res.ok ? 0 : 1;

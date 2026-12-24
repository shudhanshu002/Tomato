import type { Ctx } from '../../platform/context.ts';
import { type Tx, tx } from '../../platform/db.ts';
import { AppError, conflict } from '../../platform/errors.ts';
import { offset } from '../../platform/geo.ts';
import { newId } from '../../platform/ids.ts';
import type { Point } from '../../platform/schemas.ts';
import type { Locations } from '../locations/service.ts';
import { hashPassword, verifyPassword } from './password.ts';
import type { Role, Tokens, User } from './tokens.ts';

const PREFIX: Record<Role, string> = { customer: 'cus', restaurant: 'res', rider: 'rid', admin: 'adm' };

export interface NewAccount {
  role: Role;
  name: string;
  email: string;
  password: string;
  location?: Point | undefined;
  capacity?: number | undefined;
}

export interface ActorRequest {
  riders: number;
  restaurants: number;
  customers: number;
  near: Point;
  rider_capacity: number;
}

export function createIdentity({ db, config }: Ctx, tokens: Tokens, locations: Locations) {
  async function createAccount(input: NewAccount): Promise<User> {
    const id = newId(PREFIX[input.role]);
    const hash = await hashPassword(input.password);
    try {
      await tx(db, async (c) => {
        await c.query('INSERT INTO users(id, role, name, email, password_hash) VALUES ($1,$2,$3,$4,$5)', [
          id,
          input.role,
          input.name,
          input.email,
          hash,
        ]);
        if (input.role === 'rider') {
          await c.query('INSERT INTO riders(id, capacity) VALUES ($1,$2)', [id, input.capacity ?? 2]);
        }
        if (input.role === 'restaurant') {
          await c.query('INSERT INTO restaurants(id, lat, lng) VALUES ($1,$2,$3)', [
            id,
            input.location?.lat,
            input.location?.lng,
          ]);
        }
      });
    } catch (err) {
      if ((err as { constraint?: string }).constraint === 'users_email') {
        throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
      }
      throw err;
    }
    return { id, role: input.role };
  }

  // Compared against when the email is unknown, so both failures take the same time.
  const decoy = hashPassword('nobody has this password');

  async function login(email: string, password: string): Promise<User> {
    const { rows } = await db.query<User & { password_hash: string | null }>(
      'SELECT id, role, password_hash FROM users WHERE lower(email) = lower($1)',
      [email],
    );
    const user = rows[0];
    const ok = await verifyPassword(password, user?.password_hash ?? (await decoy));
    if (!user?.password_hash || !ok) {
      throw new AppError(401, 'BAD_CREDENTIALS', 'Email or password is wrong');
    }
    return { id: user.id, role: user.role };
  }

  async function insertUsers(c: Tx, role: Role, count: number): Promise<string[]> {
    const ids = Array.from({ length: count }, () => newId(PREFIX[role]));
    await c.query('INSERT INTO users(id, role, name) SELECT id, $2, $2 || $3 FROM unnest($1::text[]) id', [
      ids,
      role,
      ' (test)',
    ]);
    return ids;
  }

  /** Test actors have no password: hashing a hundred of them would take seconds and protect nothing. */
  async function createActors(req: ActorRequest) {
    const made = await tx(db, async (c) => {
      const riders = await insertUsers(c, 'rider', req.riders);
      const restaurants = await insertUsers(c, 'restaurant', req.restaurants);
      const customers = await insertUsers(c, 'customer', req.customers);
      await c.query('INSERT INTO riders(id, capacity) SELECT id, $2 FROM unnest($1::text[]) id', [
        riders,
        req.rider_capacity,
      ]);
      // The first restaurant is exactly at `near`. The rest stand in a 30 m ring around it.
      const spots = restaurants.map((_, i) => {
        const angle = (i / restaurants.length) * 2 * Math.PI;
        return i === 0 ? req.near : offset(req.near, 30 * Math.cos(angle), 30 * Math.sin(angle));
      });
      await c.query(
        'INSERT INTO restaurants(id, lat, lng) SELECT * FROM unnest($1::text[], $2::float8[], $3::float8[])',
        [restaurants, spots.map((s) => s.lat), spots.map((s) => s.lng)],
      );
      return { riders, restaurants, customers };
    });
    if (config.EVAL_RIDERS_START_ONLINE) {
      await Promise.all(made.riders.map((id) => locations.ping(id, req.near)));
    } else {
      // Only a hint, so Redis being away must not stop the accounts from being handed out.
      await locations.place(made.riders, req.near).catch(() => {});
    }
    const withTokens = (ids: string[], role: Role) =>
      Promise.all(ids.map(async (id) => ({ id, token: await tokens.signUser({ id, role }, '24h') })));
    const [riders, restaurants, customers] = await Promise.all([
      withTokens(made.riders, 'rider'),
      withTokens(made.restaurants, 'restaurant'),
      withTokens(made.customers, 'customer'),
    ]);
    return { riders: riders.map((r) => ({ ...r, capacity: req.rider_capacity })), restaurants, customers };
  }

  return { createAccount, login, createActors };
}

export type Identity = ReturnType<typeof createIdentity>;

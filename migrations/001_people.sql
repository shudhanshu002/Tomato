CREATE TABLE users (
  id            text PRIMARY KEY,
  role          text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          text NOT NULL,
  email         text,
  password_hash text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email ON users (lower(email)) WHERE email IS NOT NULL;

CREATE TABLE restaurants (
  id           text PRIMARY KEY REFERENCES users,
  lat          float8 NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng          float8 NOT NULL CHECK (lng BETWEEN -180 AND 180),
  prep_minutes int NOT NULL DEFAULT 15 CHECK (prep_minutes BETWEEN 1 AND 180)
);

CREATE TABLE menu_items (
  id            text PRIMARY KEY,
  restaurant_id text NOT NULL REFERENCES restaurants,
  name          text NOT NULL,
  price_paise   int NOT NULL CHECK (price_paise >= 0)
);
CREATE UNIQUE INDEX menu_items_name ON menu_items (restaurant_id, lower(name));

CREATE TABLE riders (
  id       text PRIMARY KEY REFERENCES users,
  capacity int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 10),
  active   int NOT NULL DEFAULT 0 CHECK (active >= 0),   -- accepted, not yet delivered
  reserved int NOT NULL DEFAULT 0 CHECK (reserved >= 0), -- offers still open
  -- An open offer already holds its slot, so accepting can never push a rider over the limit.
  CONSTRAINT rider_never_over_capacity CHECK (active + reserved <= capacity)
);

CREATE TABLE invites (
    id UUID PRIMARY KEY,
    name TEXT NOT NULL,
    digest TEXT UNIQUE NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked BOOLEAN NOT NULL DEFAULT false,
    redeemed_at TIMESTAMPTZ,
    key_id UUID UNIQUE REFERENCES api_keys(id),
    CHECK ((redeemed_at IS NULL) = (key_id IS NULL))
);

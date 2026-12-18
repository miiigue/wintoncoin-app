'use strict';

// One acceptance, one signed agreement. A deadline is NOT evidence of non-delivery.
exports.up=async client=>client.query(`
    CREATE TABLE IF NOT EXISTS term_sale_acceptances (
        acceptance_id BIGINT PRIMARY KEY REFERENCES publication_acceptances(id),
        publication_id BIGINT NOT NULL REFERENCES publications(id),
        buyer_id BIGINT NOT NULL REFERENCES users(id),
        seller_id BIGINT NOT NULL REFERENCES users(id) CHECK(seller_id<>buyer_id),
        wallet TEXT NOT NULL CHECK(wallet ~ '^0x[0-9a-f]{40}$'),
        units NUMERIC(78,0) NOT NULL CHECK(units>0 AND units<1e78),
        agreement JSONB NOT NULL CHECK(jsonb_typeof(agreement)='object'),
        digest TEXT NOT NULL UNIQUE CHECK(digest ~ '^0x[0-9a-f]{64}$'),
        frozen_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
        state TEXT NOT NULL DEFAULT 'frozen',
        proof JSONB CHECK(jsonb_typeof(proof)='object'),
        prepared_at TIMESTAMPTZ,
        tx_hash TEXT UNIQUE CHECK(tx_hash ~ '^0x[0-9a-f]{64}$'),
        submitted_at TIMESTAMPTZ,
        receipt JSONB CHECK(jsonb_typeof(receipt)='object'),
        closed_at TIMESTAMPTZ,
        CHECK(state IN ('frozen','withdrawn','prepared','submitted','confirmed')),
        CHECK((state IN ('prepared','submitted','confirmed'))=(proof IS NOT NULL)),
        CHECK((proof IS NOT NULL)=(prepared_at IS NOT NULL)),
        CHECK((state IN ('submitted','confirmed'))=(tx_hash IS NOT NULL)),
        CHECK((tx_hash IS NOT NULL)=(submitted_at IS NOT NULL)),
        CHECK((state='confirmed')=(receipt IS NOT NULL)),
        CHECK((state IN ('withdrawn','confirmed'))=(closed_at IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS term_sale_acceptances_active
      ON term_sale_acceptances(wallet) INCLUDE (acceptance_id,units)
      WHERE state IN ('frozen','prepared','submitted');

    CREATE OR REPLACE FUNCTION protect_term_sale_acceptance() RETURNS trigger
    LANGUAGE plpgsql AS $$
    DECLARE fields TEXT[];
    BEGIN
        IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Cannot delete term evidence'; END IF;
        IF OLD.state='frozen' AND NEW.state='withdrawn' THEN
            fields := ARRAY['state','closed_at'];
        ELSIF OLD.state='frozen' AND NEW.state='prepared' THEN
            fields := ARRAY['state','proof','prepared_at'];
        ELSIF OLD.state='prepared' AND NEW.state='submitted' THEN
            fields := ARRAY['state','tx_hash','submitted_at'];
        ELSIF OLD.state='submitted' AND NEW.state='confirmed' THEN
            fields := ARRAY['state','receipt','closed_at'];
        ELSE
            RAISE EXCEPTION 'Invalid term transition';
        END IF;
        IF (to_jsonb(NEW)-fields) IS DISTINCT FROM (to_jsonb(OLD)-fields) THEN
            RAISE EXCEPTION 'Cannot rewrite term evidence';
        END IF;
        RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS protect_term_sale ON term_sale_acceptances;
    CREATE TRIGGER protect_term_sale BEFORE UPDATE OR DELETE ON term_sale_acceptances
        FOR EACH ROW EXECUTE FUNCTION protect_term_sale_acceptance();
`);

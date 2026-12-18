'use strict';

// Historical signatures belong to one digest, never to the next quote.
exports.up=async db=>db.query(`
    CREATE TABLE IF NOT EXISTS sale_agreement_history (
        digest TEXT PRIMARY KEY CHECK(digest ~ '^0x[0-9a-f]{64}$'),
        acceptance_id BIGINT NOT NULL REFERENCES publication_acceptances(id),
        frozen_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sale_history_acceptance ON sale_agreement_history(acceptance_id,frozen_at);
    CREATE TABLE IF NOT EXISTS sale_retirements (
        digest TEXT PRIMARY KEY REFERENCES sale_agreement_history(digest),
        reason TEXT NOT NULL CHECK(reason IN ('withdrawn','unsent_expired','reverted')),
        evidence JSONB NOT NULL CHECK(jsonb_typeof(evidence)='object' AND evidence->>'digest'=digest),
        closed_at TIMESTAMPTZ NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS sale_retired_tx ON sale_retirements ((evidence->>'tx_hash'))
        WHERE reason='reverted';
    INSERT INTO sale_agreement_history(digest,acceptance_id,frozen_at)
        SELECT digest,acceptance_id,frozen_at FROM term_sale_acceptances ON CONFLICT DO NOTHING;
    INSERT INTO sale_retirements(digest,reason,evidence,closed_at)
        SELECT t.digest,'withdrawn',to_jsonb(t),t.closed_at FROM term_sale_acceptances t
        WHERE t.state='withdrawn' ON CONFLICT DO NOTHING;
    ALTER TABLE sale_approvals DROP CONSTRAINT IF EXISTS sale_approvals_digest_fkey;
    ALTER TABLE sale_approvals ADD CONSTRAINT sale_approvals_digest_fkey
        FOREIGN KEY(digest) REFERENCES sale_agreement_history(digest);
    ALTER TABLE term_sale_acceptances ADD COLUMN IF NOT EXISTS retirement_reason TEXT;

    CREATE OR REPLACE FUNCTION block_sale_history_change() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
        RAISE EXCEPTION 'Immutable sale evidence';
    END $$;
    DROP TRIGGER IF EXISTS immutable_history ON sale_agreement_history;
    CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON sale_agreement_history
        FOR EACH ROW EXECUTE FUNCTION block_sale_history_change();
    DROP TRIGGER IF EXISTS immutable_retirement ON sale_retirements;
    CREATE TRIGGER immutable_retirement BEFORE UPDATE OR DELETE ON sale_retirements
        FOR EACH ROW EXECUTE FUNCTION block_sale_history_change();
    DROP TRIGGER IF EXISTS immutable_approval ON sale_approvals;
    CREATE TRIGGER immutable_approval BEFORE UPDATE OR DELETE ON sale_approvals
        FOR EACH ROW EXECUTE FUNCTION block_sale_history_change();

    CREATE OR REPLACE FUNCTION protect_term_sale_acceptance() RETURNS trigger
    LANGUAGE plpgsql AS $$
    DECLARE fields TEXT[];
    BEGIN
        IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Cannot delete sale evidence'; END IF;
        IF TG_OP='INSERT' OR (OLD.state='withdrawn' AND NEW.state='frozen') THEN
            IF NEW.state<>'frozen' OR NEW.retirement_reason IS NOT NULL OR
              (TG_OP='UPDATE' AND (OLD.acceptance_id<>NEW.acceptance_id OR OLD.publication_id<>NEW.publication_id
                OR OLD.buyer_id<>NEW.buyer_id OR OLD.seller_id<>NEW.seller_id OR
                NOT EXISTS (SELECT 1 FROM sale_retirements WHERE digest=OLD.digest))) THEN
                RAISE EXCEPTION 'Invalid quote';
            END IF;
            INSERT INTO sale_agreement_history(digest,acceptance_id,frozen_at)
                VALUES(NEW.digest,NEW.acceptance_id,NEW.frozen_at);
            RETURN NEW;
        END IF;
        IF NEW.state='withdrawn' AND (
            (OLD.state='frozen' AND NEW.retirement_reason='withdrawn') OR
            (OLD.state='prepared' AND NEW.retirement_reason='unsent_expired' AND
                (OLD.agreement->'offer'->>'deadline')::bigint<=extract(epoch from clock_timestamp())) OR
            (OLD.state='submitted' AND NEW.retirement_reason='reverted')) THEN
            fields := ARRAY['state','closed_at','retirement_reason'];
            INSERT INTO sale_retirements(digest,reason,evidence,closed_at)
                VALUES(OLD.digest,NEW.retirement_reason,to_jsonb(OLD),NEW.closed_at);
        ELSIF OLD.state='frozen' AND NEW.state='prepared' THEN
            fields := ARRAY['state','proof','prepared_at'];
        ELSIF OLD.state='prepared' AND NEW.state='submitted' THEN
            fields := ARRAY['state','tx_hash','submitted_at'];
            IF EXISTS (SELECT 1 FROM sale_retirements WHERE reason='reverted' AND evidence->>'tx_hash'=NEW.tx_hash)
                THEN RAISE EXCEPTION 'Retired transaction'; END IF;
        ELSIF OLD.state='submitted' AND NEW.state='confirmed' THEN
            fields := ARRAY['state','receipt','closed_at'];
        ELSE
            RAISE EXCEPTION 'Invalid sale transition';
        END IF;
        IF (to_jsonb(NEW)-fields) IS DISTINCT FROM (to_jsonb(OLD)-fields) THEN
            RAISE EXCEPTION 'Cannot rewrite sale evidence';
        END IF;
        IF NEW.state='withdrawn' THEN
            NEW.proof:=NULL; NEW.prepared_at:=NULL; NEW.tx_hash:=NULL; NEW.submitted_at:=NULL;
        END IF;
        RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS protect_term_sale ON term_sale_acceptances;
    CREATE TRIGGER protect_term_sale BEFORE INSERT OR UPDATE OR DELETE ON term_sale_acceptances
        FOR EACH ROW EXECUTE FUNCTION protect_term_sale_acceptance();
`);

'use strict';

// No contiene fondos, no crea saldos ni autoriza transferencias.
exports.up = async (client,env=process.env) => {
  const demo=env.IS_DEMO_ENV==='true' && env.WINTON_ENVIRONMENT_ID==='demo' &&
    (!env.WINTON_CHAIN_ID || env.WINTON_CHAIN_ID==='11155420');
  await client.query(`
  CREATE TABLE IF NOT EXISTS rapid_delivery_policies (
    version integer PRIMARY KEY CHECK(version > 0),
    settings jsonb NOT NULL CHECK(jsonb_typeof(settings)='object'),
    actor text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );`);
  // Parámetro booleano en consulta simple (PostgreSQL no permite parámetros en multi-statement).
  await client.query(
    `INSERT INTO rapid_delivery_policies(version,settings,actor)
     VALUES (1,jsonb_build_object('enabled',$1::boolean,'allowUnfunded',$1::boolean,'globalLimit','5000','requireDualRpc',true,'rapidLimit','50','safeLimit','100','buyerLimit','50'),'demo-init')
     ON CONFLICT(version) DO NOTHING`,
    [demo]
  );
  return client.query(`

  CREATE TABLE IF NOT EXISTS rapid_deliveries (
    operation_id uuid PRIMARY KEY REFERENCES chain_operations(id),
    buyer_id integer NOT NULL REFERENCES users(id),
    seller_id integer NOT NULL REFERENCES users(id) CHECK(seller_id <> buyer_id),
    gross numeric(30,6) NOT NULL CHECK(gross>0),
    net numeric(30,6) NOT NULL CHECK(net>0 AND net<=gross),
    tx_hash text UNIQUE NOT NULL CHECK(tx_hash ~ '^0x[0-9a-f]{64}$'),
    block_hash text NOT NULL CHECK(block_hash ~ '^0x[0-9a-f]{64}$'),
    block_number bigint NOT NULL CHECK(block_number >= 0),
    policy_version integer NOT NULL REFERENCES rapid_delivery_policies(version),
    dual_verified boolean NOT NULL,
    mode text NOT NULL CHECK(mode IN ('rapid','safe','finalized')),
    state text NOT NULL CHECK(state IN ('waiting','authorized','claim','settled')),
    created_at timestamptz NOT NULL DEFAULT now(),
    next_check_at timestamptz NOT NULL DEFAULT now(),
    settled_at timestamptz,
    opened_at timestamptz,
    reason text,
    review_action text CHECK(review_action IN ('review','contacted','verified')),
    reviewed_at timestamptz,
    review_reason text,
    CHECK((state='settled')=(settled_at IS NOT NULL)),
    CHECK(state NOT IN ('authorized','claim') OR mode='rapid'),
    CHECK(state<>'claim' OR opened_at IS NOT NULL)
  );
  -- Compatible con una instalación local de la migración piloto previa.
  ALTER TABLE rapid_deliveries
    ADD COLUMN IF NOT EXISTS check_attempts smallint NOT NULL DEFAULT 0,
    DROP CONSTRAINT IF EXISTS rapid_deliveries_state_check,
    ADD CONSTRAINT rapid_deliveries_state_check CHECK(state IN ('waiting','authorized','claim','settled','resolved')),
    DROP CONSTRAINT IF EXISTS rapid_deliveries_review_action_check,
    ADD CONSTRAINT rapid_deliveries_review_action_check CHECK(review_action IN ('review','contacted','verified','resolved'));
  CREATE INDEX IF NOT EXISTS rapid_delivery_preferred ON rapid_deliveries(next_check_at,operation_id)
    WHERE state='authorized';
  CREATE INDEX IF NOT EXISTS rapid_delivery_exposure ON rapid_deliveries(buyer_id)
    INCLUDE(gross) WHERE state IN ('authorized','claim');
  CREATE INDEX IF NOT EXISTS rapid_delivery_due ON rapid_deliveries(next_check_at,operation_id)
    WHERE state <> 'settled';
  CREATE INDEX IF NOT EXISTS rapid_delivery_seller ON rapid_deliveries(seller_id,state,created_at DESC);
  CREATE INDEX IF NOT EXISTS rapid_delivery_claims ON rapid_deliveries(opened_at DESC) WHERE state='claim';
  CREATE TABLE IF NOT EXISTS rapid_delivery_reviews (
    operation_id uuid NOT NULL REFERENCES rapid_deliveries(operation_id),
    action text NOT NULL CHECK(action IN ('review','contacted','verified')),
    actor text NOT NULL,
    reason text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(operation_id,action)
  );
  ALTER TABLE rapid_delivery_reviews
    DROP CONSTRAINT IF EXISTS rapid_delivery_reviews_action_check,
    ADD CONSTRAINT rapid_delivery_reviews_action_check CHECK(action IN ('review','contacted','verified','resolved'));

  -- Versionar la actualización sin reescribir políticas ya firmadas.
  INSERT INTO rapid_delivery_policies(version,settings,actor)
    SELECT version+1,settings || '{"globalLimit":"5000"}'::jsonb,'demo-upgrade'
    FROM rapid_delivery_policies WHERE version=(SELECT max(version) FROM rapid_delivery_policies)
    AND NOT (settings ? 'globalLimit') ON CONFLICT(version) DO NOTHING;

  -- Única fila de coordinación. No es una cuenta, un saldo ni un fondo.
  CREATE TABLE IF NOT EXISTS rapid_delivery_budget (
    singleton boolean PRIMARY KEY CHECK(singleton),
    policy_version integer NOT NULL REFERENCES rapid_delivery_policies(version) DEFERRABLE INITIALLY DEFERRED,
    used numeric(30,6) NOT NULL CHECK(used>=0)
  );
  INSERT INTO rapid_delivery_budget(singleton,policy_version,used)
    SELECT true,(SELECT max(version) FROM rapid_delivery_policies),COALESCE(sum(gross),0)
    FROM rapid_deliveries WHERE state IN ('authorized','claim')
    ON CONFLICT(singleton) DO NOTHING;

  CREATE OR REPLACE FUNCTION rapid_delivery_release_budget() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    UPDATE rapid_delivery_budget SET used=used-OLD.gross WHERE singleton;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing delivery budget'; END IF;
    RETURN NEW;
  END;
  $$;
  DROP TRIGGER IF EXISTS rapid_delivery_release ON rapid_deliveries;
  CREATE TRIGGER rapid_delivery_release AFTER UPDATE OF state ON rapid_deliveries
    FOR EACH ROW WHEN (OLD.state IN ('authorized','claim') AND NEW.state IN ('settled','resolved'))
    EXECUTE FUNCTION rapid_delivery_release_budget();

  -- Inmutabilidad bancaria append-only SOC 2 para políticas e historial de revisiones.
  CREATE OR REPLACE FUNCTION rapid_delivery_immutable_row() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    RAISE EXCEPTION 'Registros de auditoría de entrega rápida son inmutables (append-only)';
  END;
  $$;
  DROP TRIGGER IF EXISTS rapid_delivery_policies_immutable ON rapid_delivery_policies;
  CREATE TRIGGER rapid_delivery_policies_immutable BEFORE UPDATE OR DELETE ON rapid_delivery_policies
    FOR EACH ROW EXECUTE FUNCTION rapid_delivery_immutable_row();
  DROP TRIGGER IF EXISTS rapid_delivery_reviews_immutable ON rapid_delivery_reviews;
  CREATE TRIGGER rapid_delivery_reviews_immutable BEFORE UPDATE OR DELETE ON rapid_delivery_reviews
    FOR EACH ROW EXECUTE FUNCTION rapid_delivery_immutable_row();
`);
};

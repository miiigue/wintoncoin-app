'use strict';
exports.up=async client=>client.query(`
    CREATE TABLE IF NOT EXISTS sale_approvals (
        digest TEXT NOT NULL REFERENCES term_sale_acceptances(digest),
        participant TEXT NOT NULL CHECK(participant IN ('buyer','seller')),
        user_id BIGINT NOT NULL REFERENCES users(id),
        signature BYTEA NOT NULL CHECK(octet_length(signature) BETWEEN 65 AND 16384),
        approved_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY(digest,participant), UNIQUE(digest,user_id)
    );
    CREATE INDEX IF NOT EXISTS term_sale_publication_active
    ON term_sale_acceptances(publication_id) WHERE state IN ('frozen','prepared','submitted');
    CREATE INDEX IF NOT EXISTS term_sale_reconcile_active
    ON term_sale_acceptances(acceptance_id) WHERE state IN ('frozen','prepared','submitted');
`);

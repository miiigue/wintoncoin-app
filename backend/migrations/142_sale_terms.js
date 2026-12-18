'use strict';
exports.up=async client=>client.query('ALTER TABLE publications ADD COLUMN IF NOT EXISTS sale_terms JSONB');

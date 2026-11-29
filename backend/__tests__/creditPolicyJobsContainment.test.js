'use strict';

/**
 * Pruebas focalizadas del parche mínimo de contención de creditPolicyJobs.js
 * compatible con 330ce7c (sin dependencias de 9e9fbec ni RiskRegistry v1).
 *
 * Cubre CODEX-222 #1 y corrección de mock CODEX-223:
 *  1. Incidencia vencida 4/5 bajo write gate cerrado (PRELAUNCH_ACTIVE):
 *     0 firmas, 0 escrituras, retry_count=4 y status='open' preservados.
 *  2. Carrera 503 (V6_CONTRACTS_BLOCKED) si el gate cierra durante syncCreditLimitOnChain:
 *     0 escrituras de recordIssue, retry_count=4 y status='open' preservados.
 *  3. Fallo real con gate abierto: SELECT retry_count, max_retries devuelve 4/5 y
 *     recordIssue pasa explícitamente retry_count=5 y status='dead_letter' al INSERT;
 *     retryIssue manual reinicia explícitamente retry_count=0 y retry_requested=TRUE.
 */

const creditPolicyJobs = require('../src/services/creditPolicyJobs');

function createMockPool({ initialIssue }) {
    const state = {
        issue: { ...initialIssue },
        writes: []
    };

    const client = {
        query: jest.fn(async (sql, params = []) => {
            const q = String(sql).replace(/\s+/g, ' ').trim();
            if (q.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ acquired: true }], rowCount: 1 };
            if (q.startsWith('SELECT pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }], rowCount: 1 };
            if (q.startsWith('SELECT * FROM credit_policy_jobs')) {
                return { rows: [{ version_id: 1, state: 'complete_with_issues', cursor_id: 10, operation_id: null, pending_user_id: null }], rowCount: 1 };
            }
            if (q.includes('FROM credit_policy_versions')) {
                return { rows: [{ id: 1 }], rowCount: 1 };
            }
            if (q.startsWith("UPDATE credit_policy_jobs SET state = 'superseded'")) return { rows: [], rowCount: 0 };
            if (q.startsWith('SELECT retry_count, max_retries FROM credit_policy_issues')) {
                return {
                    rows: [{
                        retry_count: state.issue.retry_count,
                        max_retries: state.issue.max_retries
                    }],
                    rowCount: 1
                };
            }
            if (q.startsWith('SELECT * FROM credit_policy_issues')) {
                const i = state.issue;
                const due = i.retry_requested === true || i.status === 'retrying' || (i.status === 'open' && i.retry_count < i.max_retries);
                return { rows: due ? [{ ...i }] : [], rowCount: due ? 1 : 0 };
            }
            if (q.startsWith('INSERT INTO credit_policy_issues')) {
                // Aplica exactamente los parámetros reales calculados por recordIssue (cero incremento artificial).
                state.writes.push({ sql: q, params: [...params] });
                state.issue.operation_id = params[2];
                state.issue.reason = params[3];
                state.issue.status = params[4];
                state.issue.retry_count = params[5];
                state.issue.max_retries = params[7];
                state.issue.last_error = params[8];
                state.issue.retry_requested = false;
                return { rows: [], rowCount: 1 };
            }
            if (q.startsWith("UPDATE credit_policy_issues SET status = 'open', retry_requested = TRUE, retry_count = 0")) {
                state.writes.push({ sql: q, params: [...params] });
                state.issue.status = 'open';
                state.issue.retry_requested = true;
                state.issue.retry_count = 0;
                return { rows: [{ ...state.issue }], rowCount: 1 };
            }
            if (q.startsWith('UPDATE credit_policy_jobs')) return { rows: [], rowCount: 0 };
            return { rows: [], rowCount: 0 };
        }),
        release: jest.fn()
    };

    const pool = {
        connect: jest.fn(async () => client),
        query: jest.fn((sql, params) => client.query(sql, params))
    };

    return { pool, client, state };
}

describe('creditPolicyJobs — Parche mínimo de contención compatible con 330ce7c (CODEX-222 #1 / CODEX-223)', () => {
    const expiredIssue4of5 = {
        version_id: 1,
        user_id: 7,
        operation_id: null,
        reason: 'RETRY_UNAVAILABLE',
        status: 'open',
        retry_requested: false,
        retry_count: 4,
        max_retries: 5,
        next_retry_at: new Date(Date.now() - 60_000).toISOString(),
        last_error: 'gate_closed'
    };

    test('1. Gate cerrado (PRELAUNCH_ACTIVE): pausa con 0 firmas, 0 escrituras y preserva retry_count=4 / status=open', async () => {
        const { pool, state } = createMockPool({ initialIssue: expiredIssue4of5 });
        const scoreService = { syncCreditLimitOnChain: jest.fn() };
        const writeGate = {
            operationalStatus: jest.fn(async () => ({
                enabled: false,
                preLaunchActive: true,
                reason: 'PRELAUNCH_ACTIVE'
            }))
        };

        const result = await creditPolicyJobs.tick(pool, scoreService, { writeGate });

        expect(result).toEqual({ paused: true, reason: 'PRELAUNCH_ACTIVE' });
        expect(scoreService.syncCreditLimitOnChain).not.toHaveBeenCalled();
        expect(state.writes).toHaveLength(0);
        expect(state.issue.retry_count).toBe(4);
        expect(state.issue.status).toBe('open');
    });

    test('2. Carrera 503 (V6_CONTRACTS_BLOCKED) durante syncCreditLimitOnChain: preserva retry_count=4 y status=open', async () => {
        const { pool, state } = createMockPool({ initialIssue: expiredIssue4of5 });
        const gateErr = Object.assign(new Error('V6 contracts frozen'), {
            status: 503,
            code: 'V6_CONTRACTS_BLOCKED'
        });
        const scoreService = { syncCreditLimitOnChain: jest.fn(async () => { throw gateErr; }) };
        const writeGate = {
            operationalStatus: jest.fn(async () => ({ enabled: true, preLaunchActive: false }))
        };

        const result = await creditPolicyJobs.tick(pool, scoreService, { writeGate });

        expect(result).toEqual({ paused: true, reason: 'V6_CONTRACTS_BLOCKED' });
        expect(scoreService.syncCreditLimitOnChain).toHaveBeenCalledTimes(1);
        expect(state.writes).toHaveLength(0);
        expect(state.issue.retry_count).toBe(4);
        expect(state.issue.status).toBe('open');
    });

    test('3. Fallo real con gate abierto calcula y persiste retry_count=5 / status=dead_letter y retryIssue manual reinicia a 0', async () => {
        const { pool, state } = createMockPool({ initialIssue: expiredIssue4of5 });
        const scoreService = {
            syncCreditLimitOnChain: jest.fn(async () => {
                throw new Error('RPC_TIMEOUT_TRANSIENT');
            })
        };
        const writeGate = {
            operationalStatus: jest.fn(async () => ({ enabled: true, preLaunchActive: false }))
        };

        await creditPolicyJobs.tick(pool, scoreService, { writeGate });

        expect(scoreService.syncCreditLimitOnChain).toHaveBeenCalledTimes(1);
        const insertWrite = state.writes.find(w => w.sql.startsWith('INSERT INTO credit_policy_issues'));
        expect(insertWrite).toBeDefined();
        expect(insertWrite.params[0]).toBe(1);
        expect(insertWrite.params[1]).toBe(7);
        expect(insertWrite.params[3]).toBe('RETRY_UNAVAILABLE');
        expect(insertWrite.params[4]).toBe('dead_letter');
        expect(insertWrite.params[5]).toBe(5);
        expect(insertWrite.params[7]).toBe(5);
        expect(insertWrite.params[8]).toBe('RPC_TIMEOUT_TRANSIENT');
        expect(state.issue.retry_count).toBe(5);
        expect(state.issue.status).toBe('dead_letter');

        const retried = await creditPolicyJobs.retryIssue(pool, 1, 7);
        expect(retried).toBeTruthy();
        expect(state.issue.retry_count).toBe(0);
        expect(state.issue.status).toBe('open');
        expect(state.issue.retry_requested).toBe(true);
    });
});

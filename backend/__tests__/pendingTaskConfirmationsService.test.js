'use strict';

const {
    MAX_PENDING_TASK_CONFIRMATIONS,
    PENDING_TASK_CONFIRMATIONS_SQL,
    buildPendingTaskConfirmationItem,
    listPendingTaskConfirmationsForUser
} = require('../src/services/pendingTaskConfirmationsService');

describe('pendingTaskConfirmationsService', () => {
    test('rechaza 401 si no hay userId válido y 503 si no hay db', async () => {
        await expect(listPendingTaskConfirmationsForUser(null, { userId: 1 }))
            .rejects.toMatchObject({ status: 503 });
        await expect(listPendingTaskConfirmationsForUser({ query: jest.fn() }, {}))
            .rejects.toMatchObject({ status: 401 });
        await expect(listPendingTaskConfirmationsForUser({ query: jest.fn() }, { userId: -5 }))
            .rejects.toMatchObject({ status: 401 });
    });

    test('consulta SQL parametrizada filtra author_id, status completed, category request y sin ventas/booster', async () => {
        const db = {
            query: jest.fn().mockResolvedValue({
                rows: [{
                    acceptance_id: 42,
                    publication_id: 99,
                    title: 'Pintar pared',
                    worker_username: 'juan',
                    requires_evidence: true,
                    evidence_count: 2,
                    amount: '25.000000',
                    submitted_at: '2027-01-01T20:00:00.000Z'
                }]
            })
        };

        const items = await listPendingTaskConfirmationsForUser(db, { userId: 7 }, { limit: 100 });
        expect(db.query).toHaveBeenCalledTimes(1);
        expect(db.query).toHaveBeenCalledWith(PENDING_TASK_CONFIRMATIONS_SQL, [7, MAX_PENDING_TASK_CONFIRMATIONS]);
        expect(PENDING_TASK_CONFIRMATIONS_SQL).toContain('p.author_id = $1');
        expect(PENDING_TASK_CONFIRMATIONS_SQL).toContain("pa.status = 'completed'");
        expect(PENDING_TASK_CONFIRMATIONS_SQL).toContain("p.category = 'request'");

        expect(items).toEqual([{
            acceptanceId: 42,
            publicationId: 99,
            title: 'Pintar pared',
            workerUsername: 'juan',
            requiresEvidence: true,
            evidenceCount: 2,
            amount: '25.000000',
            submittedAt: '2027-01-01T20:00:00.000Z'
        }]);
    });

    test('descarta filas corruptas/incompletas y no expone campos no autorizados', () => {
        expect(buildPendingTaskConfirmationItem(null)).toBeNull();
        expect(buildPendingTaskConfirmationItem({ acceptance_id: 0, publication_id: 1, title: 'x', worker_username: 'a' })).toBeNull();
        expect(buildPendingTaskConfirmationItem({ acceptance_id: 1, publication_id: 2, title: '  ', worker_username: 'a' })).toBeNull();
        const clean = buildPendingTaskConfirmationItem({
            acceptance_id: 10,
            publication_id: 11,
            title: 'Limpieza',
            worker_username: 'maria',
            requires_evidence: false,
            evidence_count: 0,
            amount: 'invalid',
            email: 'secret@example.com'
        });
        expect(clean).toEqual({
            acceptanceId: 10,
            publicationId: 11,
            title: 'Limpieza',
            workerUsername: 'maria',
            requiresEvidence: false,
            evidenceCount: 0
        });
        expect(clean.email).toBeUndefined();
    });
});

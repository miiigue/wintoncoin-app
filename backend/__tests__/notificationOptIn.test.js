'use strict';

/**
 * Pruebas unitarias con dobles para notificaciones opt-in de tareas oficiales (CODEX-340).
 * Sin envíos reales ni conexión a PostgreSQL.
 */
const fs = require('fs');
const path = require('path');

describe('notificationService — OFFICIAL_TASKS opt-in estricto (CODEX-340)', () => {
  let service;
  let mockQuery;
  let mockSendNotification;
  const origPub = process.env.VAPID_PUBLIC_KEY;
  const origPriv = process.env.VAPID_PRIVATE_KEY;

  beforeEach(() => {
    jest.resetModules();
    process.env.VAPID_PUBLIC_KEY = 'fixture-public-key';
    process.env.VAPID_PRIVATE_KEY = 'fixture-private-key';
    mockQuery = jest.fn(async () => ({ rows: [] }));
    mockSendNotification = jest.fn(async () => ({}));

    jest.doMock('../src/config/db', () => ({ query: mockQuery }));
    jest.doMock('web-push', () => ({
      setVapidDetails: jest.fn(),
      sendNotification: mockSendNotification
    }));

    service = require('../src/services/notificationService');
  });

  afterAll(() => {
    if (origPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = origPub;
    if (origPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = origPriv;
  });

  test('OFFICIAL_TASKS está registrado y tipos desconocidos fallan cerrado en broadcast', async () => {
    expect(service.VALID_NOTIFICATION_TYPES).toContain('OFFICIAL_TASKS');
    expect(service.normalizeType('OFFICIAL_TASKS', { strict: true })).toBe('OFFICIAL_TASKS');
    await expect(service.sendNotificationToAll({ title: 'x', body: 'y' }, 'UNKNOWN_TYPE'))
      .rejects.toThrow(/Tipo de notificación inválido/);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockSendNotification).not.toHaveBeenCalled();
  });

  test('shouldSendByPreference exige booleano true explícito para OFFICIAL_TASKS', () => {
    expect(service.shouldSendByPreference({}, 'OFFICIAL_TASKS')).toBe(false);
    expect(service.shouldSendByPreference(null, 'OFFICIAL_TASKS')).toBe(false);
    expect(service.shouldSendByPreference({ social: true, marketing: true }, 'OFFICIAL_TASKS')).toBe(false);
    expect(service.shouldSendByPreference({ official_tasks: false }, 'OFFICIAL_TASKS')).toBe(false);
    expect(service.shouldSendByPreference({ official_tasks: 'true' }, 'OFFICIAL_TASKS')).toBe(false);
    expect(service.shouldSendByPreference({ official_tasks: true }, 'OFFICIAL_TASKS')).toBe(true);
    // Seguridad y transaccionales siguen siempre activos
    expect(service.shouldSendByPreference({ security: false, transactional: false }, 'SECURITY')).toBe(true);
    expect(service.shouldSendByPreference({ security: false, transactional: false }, 'TRANSACTIONAL')).toBe(true);
  });

  test('sendNotificationToAll(OFFICIAL_TASKS) filtra por booleano true explícito sin degradar a SOCIAL', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 1, endpoint: 'https://push.invalid/1', keys_p256dh: 'k1', keys_auth: 'a1' }]
    });

    const res = await service.sendNotificationToAll({ title: 'Oficial', body: 'Nueva tarea' }, 'OFFICIAL_TASKS');
    expect(res).toEqual({ sent: 1, failed: 0, total: 1 });
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/jsonb_typeof\(u\.notification_preferences->\$1\)\s*=\s*'boolean'/i);
    expect(params).toEqual(['official_tasks']);
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
  });

  test('getUserPreferences y updateUserPreferences: default false, opt-in, patch parcial atómico y revocación', async () => {
    // 1. Cuenta antigua con solo social: true -> official_tasks es false
    mockQuery.mockResolvedValueOnce({ rows: [{ notification_preferences: { social: true } }] });
    const legacy = await service.getUserPreferences(7);
    expect(legacy.official_tasks).toBe(false);
    expect(legacy.social).toBe(true);

    // 2. Activar opt-in explícito (true) mediante actualización parcial JSONB atómica
    mockQuery.mockResolvedValueOnce({
      rows: [{ notification_preferences: { security: true, transactional: true, social: true, official_tasks: true } }]
    });
    const optedIn = await service.updateUserPreferences(7, { official_tasks: true });
    expect(optedIn.official_tasks).toBe(true);
    expect(optedIn.security).toBe(true);
    expect(optedIn.transactional).toBe(true);
    const [sql2, params2] = mockQuery.mock.calls[1];
    expect(sql2).toMatch(/COALESCE\(notification_preferences, '\{\}'::jsonb\) \|\| \$1::jsonb/i);
    expect(JSON.parse(params2[0])).toEqual({ security: true, transactional: true, official_tasks: true });

    // 3. Editar otra opción (social: false) NO incluye official_tasks en el patch (no sobrescribe revocación concurrente)
    mockQuery.mockResolvedValueOnce({
      rows: [{ notification_preferences: { security: true, transactional: true, social: false, official_tasks: false } }]
    });
    const editedOther = await service.updateUserPreferences(7, { social: false });
    expect(editedOther.social).toBe(false);
    expect(editedOther.official_tasks).toBe(false);
    const [, params3] = mockQuery.mock.calls[2];
    expect(JSON.parse(params3[0])).toEqual({ security: true, transactional: true, social: false });
    expect(JSON.parse(params3[0]).official_tasks).toBeUndefined();

    // 4. Revocar (official_tasks: false)
    mockQuery.mockResolvedValueOnce({
      rows: [{ notification_preferences: { security: true, transactional: true, social: false, official_tasks: false } }]
    });
    const revoked = await service.updateUserPreferences(7, { official_tasks: false });
    expect(revoked.official_tasks).toBe(false);
    const [, params4] = mockQuery.mock.calls[3];
    expect(JSON.parse(params4[0])).toEqual({ security: true, transactional: true, official_tasks: false });

    // 5. Valor no booleano ('true') se ignora y no entra al patch
    mockQuery.mockResolvedValueOnce({
      rows: [{ notification_preferences: { security: true, transactional: true, social: false, official_tasks: false } }]
    });
    const nonBool = await service.updateUserPreferences(7, { official_tasks: 'true' });
    expect(nonBool.official_tasks).toBe(false);
    const [, params5] = mockQuery.mock.calls[4];
    expect(JSON.parse(params5[0])).toEqual({ security: true, transactional: true });
  });

  test('sendNotificationToUser respeta OFFICIAL_TASKS opt-in y preserva tareas dirigidas SOCIAL', async () => {
    // Usuario antiguo con social:true pero sin official_tasks -> bloqueado para OFFICIAL_TASKS
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 10, endpoint: 'https://push.invalid/10', keys_p256dh: 'k', keys_auth: 'a', notification_preferences: { social: true } }]
    });
    const blocked = await service.sendNotificationToUser(5, { title: 'Oficial', body: 'Test' }, 'OFFICIAL_TASKS');
    expect(blocked.sent).toBe(0);
    expect(mockSendNotification).not.toHaveBeenCalled();

    // Tarea dirigida (SOCIAL) sí llega al mismo usuario
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 10, endpoint: 'https://push.invalid/10', keys_p256dh: 'k', keys_auth: 'a', notification_preferences: { social: true } }]
    });
    const directed = await service.sendNotificationToUser(5, { title: 'Asignada', body: 'Test' }, 'SOCIAL');
    expect(directed.sent).toBe(1);
    expect(mockSendNotification).toHaveBeenCalledTimes(1);
  });

  test('publicación de usuario no invoca broadcast; tarea oficial pública usa OFFICIAL_TASKS y dirigida usa sendNotificationToUser', () => {
    const pubCtrl = fs.readFileSync(path.join(__dirname, '../src/controllers/publicationController.js'), 'utf8');
    expect(pubCtrl).not.toMatch(/sendNotificationToAll\s*\(/);
    expect(pubCtrl).toMatch(/sendNotificationToUser\s*\(/);

    const adminPubCtrl = fs.readFileSync(path.join(__dirname, '../src/controllers/admin/adminPublicationsController.js'), 'utf8');
    expect(adminPubCtrl).toMatch(/sendNotificationToAll\([\s\S]*?'OFFICIAL_TASKS'\)/);
    expect(adminPubCtrl).toMatch(/sendNotificationToUser\(/);
  });
});

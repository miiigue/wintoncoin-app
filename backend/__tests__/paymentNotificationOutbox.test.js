'use strict';

const {
  enqueuePaymentNotifications,
  buildDiscreetPush,
  buildReceiptEmail,
  outcome
} = require('../src/services/paymentNotificationOutbox');

describe('paymentNotificationOutbox (CODEX-287)', () => {
  test('encola exactamente 4 filas idempotentes priorizando al receptor', async () => {
    const calls = [];
    const client = {
      query: jest.fn(async (sql, params) => {
        calls.push({ sql, params });
        return { rowCount: 4 };
      })
    };
    const count = await enqueuePaymentNotifications(client, {
      operationKey: 'marketplace:op-123',
      payerId: 11,
      receiverId: 8,
      payerReceipt: { reference: 'op-123', amount: '2.0', fee: '0.1', total: '2.1', blueUsed: '0.5', redAssumed: '1.6', durationDays: 30, concept: 'Lavar auto' },
      receiverReceipt: { reference: 'op-123', netAmount: '2.0', amount: '2.0', fee: '0.1', concept: 'Lavar auto' }
    });
    expect(count).toBe(4);
    expect(calls[0].sql).toContain('ON CONFLICT');
    expect(JSON.parse(calls[0].params[1]).map(c => [c.event_type,c.recipient,c.channel])).toEqual([
      ['payment_received', 8, 'push'],
      ['payment_received', 8, 'email'],
      ['payment_sent', 11, 'push'],
      ['payment_sent', 11, 'email']
    ]);
  });

  test('push discreto en pantalla bloqueada no expone importes, conceptos ni nombres', () => {
    const rx = buildDiscreetPush('payment_received');
    const tx = buildDiscreetPush('payment_sent');
    for (const p of [rx, tx]) {
      expect(p.title).toBeTruthy();
      expect(p.body).toBeTruthy();
      expect(p.title + ' ' + p.body).not.toMatch(/BLUE|RED|IOU|\d|@|Lavar/i);
    }
  });

  test('correo de comprobante usa BLUE real (nunca BLUE IOU) y no promete disponibilidad inmediata ni 30 días fijos', () => {
    const rxMail = buildReceiptEmail('rx@example.test', 'payment_received', {
      reference: '12345678-abcd',
      concept: 'Lavar auto',
      netAmount: '2.0',
      fee: '0.1'
    });
    expect(rxMail.amount).toBe('2.0 BLUE');
    expect(rxMail.subject).not.toMatch(/IOU/i);
    expect(JSON.stringify(rxMail)).not.toMatch(/IOU|30 días/i);
    expect(rxMail.details.find(d => d.label === 'Disponibilidad').value).toMatch(/reglas vigentes/i);

    const txMail = buildReceiptEmail('tx@example.test', 'payment_sent', {
      reference: '12345678-abcd',
      concept: 'Lavar auto',
      amount: '2.0',
      fee: '0.1',
      total: '2.1',
      blueUsed: '0.5',
      redAssumed: '1.6',
      durationDays: 30
    });
    expect(txMail.amount).toBe('2.1 BLUE');
    expect(txMail.details).toContainEqual({label:'Importe sin comisión', value:'2.0 BLUE'});
    expect(txMail.details.find(d => d.label === 'Compromiso RED nuevo').value).toBe('1.6 RED');
  });

  test.each([
    ['email',{accepted:true},'sent'],['email',{simulated:true},'simulated'],
    ['email',undefined,'uncertain'],['push',{sent:0,failed:0},'skipped'],
    ['push',{sent:1,failed:1},'uncertain'],['push',{statusCode:410},'skipped'],
    ['push',{statusCode:429},'pending'],['push',{error:true},'uncertain']
  ])('%s con %j => %s',(channel,result,status)=>expect(outcome(result,channel)).toBe(status));
});

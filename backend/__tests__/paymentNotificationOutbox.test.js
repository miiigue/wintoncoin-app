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

  test('correo de Demo distingue el destinatario y los importes de cada cuenta, con fecha UTC', () => {
    const common={reference:'sale-7',concept:'Trabajo',settledAt:'2026-12-23T17:31:00Z',amount:'100.0'};
    const sent=buildReceiptEmail('buyer@example.test','payment_sent',{
      ...common,recipient:'seller',fee:'5.0',total:'105.0',redAssumed:'85.0',blueUsed:'20.0',durationDays:30
    });
    const received=buildReceiptEmail('seller@example.test','payment_received',{
      ...common,payer:'buyer',fee:'4.0',netAmount:'96.0',amortizedBlue:'3.0'
    });
    const fields=mail=>Object.fromEntries(mail.details.map(d=>[d.label,d.value]));
    for(const mail of [sent,received]){
      expect(mail.subject).toContain('[DEMO]');
      expect(mail.message).toContain('ficticios');
      expect(fields(mail)['Fecha de registro']).toMatch(/17:31 UTC$/);
      expect(fields(mail).Concepto).toBe('Trabajo');
    }
    expect(fields(sent)).toMatchObject({Para:'@seller','Comisión':'5.0 BLUE','Total de la operación':'105.0 BLUE','Compromiso RED nuevo':'85.0 RED'});
    expect(fields(received)).toMatchObject({De:'@buyer','Comisión':'4.0 BLUE','Neto recibido':'96.0 BLUE','Amortización aplicada':'3.0 BLUE'});
    expect(fields(received)['Compromiso RED nuevo']).toBeUndefined();
    expect(fields(sent)['Amortización aplicada']).toBeUndefined();
  });

  test('plantilla de base de datos mantiene asunto Demo y contenido literal escapado', async()=>{
    const send=jest.fn(async()=>({MessageId:'mock'}));
    const env=process.env;
    try {
      process.env={...env,NODE_ENV:'test',AWS_REGION:'fixture',SES_FROM_EMAIL:'demo@example.test'};
      jest.doMock('../src/config/db',()=>({query:async()=>({rowCount:1,rows:[{
        subject:'Recibo genérico',body_html:'<h1>{{title}}</h1>{{message}}{{details_table}}'
      }]})}));
      jest.doMock('@aws-sdk/client-ses',()=>({
        SESClient:class{send(cmd){return send(cmd);}},
        SendEmailCommand:class{constructor(input){this.input=input;}}
      }));
      const mail=buildReceiptEmail('buyer@example.test','payment_sent',{
        reference:'sale-7',concept:'<prueba> $&',total:'105.0',amount:'100.0',fee:'5.0'
      });
      const {sendTransactionEmail}=require('../src/services/emailService');
      expect(await sendTransactionEmail({...mail,paymentReceipt:true})).toEqual({accepted:true});
      expect(send).toHaveBeenCalledTimes(1);
      const msg=send.mock.calls[0][0].input.Message;
      expect(msg.Subject.Data).toBe(mail.subject);
      expect(msg.Body.Html.Data).toContain('&lt;prueba&gt; $&amp;');
      expect(msg.Body.Html.Data).not.toContain('{{details_table}}');
      expect(msg.Body.Text.Data).toContain('105.0 BLUE');
    } finally {
      process.env=env;
      jest.dontMock('../src/config/db');
      jest.dontMock('@aws-sdk/client-ses');
    }
  });

  test.each([
    ['email',{accepted:true},'sent'],['email',{simulated:true},'simulated'],
    ['email',undefined,'uncertain'],['push',{sent:0,failed:0},'skipped'],
    ['push',{sent:1,failed:1},'uncertain'],['push',{statusCode:410},'skipped'],
    ['push',{statusCode:429},'pending'],['push',{error:true},'uncertain']
  ])('%s con %j => %s',(channel,result,status)=>expect(outcome(result,channel)).toBe(status));
});

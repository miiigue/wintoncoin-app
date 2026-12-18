# Publicaciones y comisiones V6.1

Decisiones de producto del 14 de diciembre de 2026. Especificación para Demo, pendiente de implementación integral.

## Participantes

El autor nunca puede actuar como contraparte de su propia publicación. No puede comprar su venta, donar a su causa ni aceptar o ejecutar su propia solicitud. Puede participar en publicaciones ajenas. Aplicar también a ventas rápidas, repeticiones, reintentos y pagos IOU. Validar la identidad autenticada y los identificadores de cuenta antes de reservar cupos o pedir firmas. Rechazar pagos entre la misma billetera en el contrato.

## Comisiones

- Cobrar una sola vez por liquidación exitosa. Crear, cancelar, vencer o fallar sin liquidación no genera comisión de plataforma.
- Comisión de venta del 4 % sobre el precio, descontada al vendedor. El pagador cubre el precio más el 5 % ordinario y el adicional pactado. Admitir cero explícito. Configuración independiente por política, con espera administrativa de 48 horas.
- Permitir configurar por separado las comisiones de donación del donante y del beneficiario, incluido el valor cero. Los valores iniciales para donaciones quedan pendientes.
- Mostrar y vincular a la autorización el desglose, tipo de publicación, partes, importe bruto, neto y tasas. Rechazar cambios no consentidos. Evitar operaciones adicionales para cobrar comisiones.
- Mantener emisión y quema pareadas BLUE y RED 1 a 1 en cada operación. En una venta ordinaria de 100 con reserva activa, el comprador cubre 105, el vendedor recibe 96, Tesorería recibe 5 y la reserva recibe 4. El aporte de BLUE previo debe reflejarse en la quema pareada.

## Solicitudes confirmadas por Miguel el 14 de diciembre

El solicitante paga al trabajador externo y asume exclusivamente la comisión del pagador. El trabajador recibe íntegro el importe ofrecido. El solicitante no puede ejecutar su propia tarea.

## Plazo de compromiso y cobertura FIFO

Decisión de Miguel para Demo del 17 de diciembre de 2026. Solo ventas. Plazos adicionales de 30, 60, 90, 120, 150 o 180 días. Sin acumulación con prórrogas. Un vencimiento a los 30 días ordinarios más el período adicional. Amortización voluntaria, comisión pactada al inicio sujeta a revisión jurídica. Las cuotas se estudiarán por separado.

Calcular el adicional lineal sobre el precio, 2 puntos porcentuales por cada 30 días adicionales hasta el tope del 20 %. Con seis períodos resulta 12 %. Cada comisión se redondea hacia abajo a seis decimales por separado. El vendedor recibe el neto. Tesorería recibe la comisión del pagador y el adicional por plazo. La comisión del vendedor va a la reserva independiente cuando se habilita y a Tesorería en caso contrario. En la misma transacción se emite por cada destino exactamente el mismo importe de BLUE y RED. El comprador asume los RED. Las comisiones y el neto comparten el bloqueo estricto y el parking ordinario.

La asignación de comisiones y la negociación en FIFO son controles independientes. Vincular la reserva una sola vez con el protocolo congelado y suministro cero. Verificar los enlaces en ambas direcciones y las tres direcciones independientes antes de activarla. Las órdenes requieren dos aprobaciones distintas dentro de una hora. Los límites requieren dos aprobaciones y 48 horas de espera. En Demo el máximo inicial por ventana de 24 horas es 100 unidades por activo. Pausar debe impedir cruces incluso de órdenes anteriores, conservando la cancelación a favor de la reserva cuando el modo global permita salidas. Sin retiros externos ni acceso a garantías personales.

En venta a plazo se exige capacidad base libre para el total con comisiones. No se consume BLUE del comprador al originar el plazo. El cupo específico agregado comienza en 100 % de la base. Mantenerlo ocupado durante el bloqueo aunque se amortice y liberar después según el saldo pendiente. Una venta ordinaria admite pago mixto con quema pareada. Nunca descontar comisión de venta al trabajador.

La cobertura efectiva de vencidos con USDT reservados evita penalización mientras alcance al precio neto vigente. Para reutilizar capacidad antes del cruce, el contrato reserva margen hasta el máximo de comisión FIFO. Ese margen no se cobra de antemano. El saldo reservado no puede usarse dos veces. Al reutilizar el cupo, impedir cancelar el respaldo necesario. El cruce parcial quema solo los pares efectivamente amortizados. No destinar el excedente automático al pago anticipado de compras posteriores.

## Integración y límites

Las ventas nuevas requieren oferta vigente, dos consentimientos y recibo verificado. La ruta ordinaria se distingue por el desglose del pago mixto y el evento SaleSettled. Para la ampliada verificar TermSaleSettled y TermFeeDistributed. No tratar un acuerdo preparado como enviado. Una recuperación solo reconstruye la llamada idéntica y exige conciliar el envío antes de cualquier retransmisión.

Mantener el selector inactivo hasta verificar el manifiesto, el operador de ventas, el contrato independiente de reserva, el proceso de firmas y el cierre contable. La existencia del código local no acredita despliegue.

## Criterios de aceptación

Comprobar participantes idénticos, permisos, tasas cero, redondeo a seis decimales, cambios de tarifa, cupos concurrentes, pagos mixtos, cancelación y reintentos sin duplicados. Comparar gas, firmas, llamadas de red y latencia con V6 bajo las mismas condiciones.

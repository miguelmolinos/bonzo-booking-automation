import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCalendarEventResource,
  classifyBonzoEmailStatus,
  parseBonzoEmail,
  parseSpanishDate,
} from '../src/email-parser.mjs';
import { getCandidateRooms, resolveRoom } from '../config/rooms.mjs';

const SAMPLE_APPROVED_HTML = `
Tu solicitud de reserva de sala ha sido aprobada. Todos los detalles te los indicamos a continuación:
<br /><br />
<h3>Detalles</h3><table><tbody>
<tr><td><strong>ID de Reserva</strong></td><td><span>27755</em></td></tr>
<tr><td><strong>ID de Sala</strong></td><td><span>7</em></td></tr>
<tr><td><strong>Sala</strong></td><td><span>Sala 2 Canciller (Madrid)</em></td></tr>
<tr><td><strong>Idioma</strong></td><td><span>Spanish (Español)</em></td></tr>
</tbody></table><br /><table><tbody>
<tr><td><strong>Día reservado</strong></td><td><span>22 Noviembre 2026</em></td></tr>
<tr><td><strong>De (hora)</strong></td><td><span>19:00</em></td></tr>
<tr><td><strong>A (hora)</strong></td><td><span>21:00</em></td></tr>
<tr><td><strong>Precio</strong></td><td><strong>32&#8364;</strong></td></tr>
</tbody></table><br /><table><tbody>
<tr><td><strong>Forma de Pago</strong></td><td><span>En instalaciones</em></td></tr>
<tr><td><strong>Total</strong></td><td><strong>32&#8364;</strong></td></tr>
</tbody></table>
<h3>Datos de Reserva</h3><table><tbody>
<tr><td><strong>Nombre</strong></td><td><span>Alex</em></td></tr>
<tr><td><strong>Apellidos</strong></td><td><span>García López</em></td></tr>
<tr><td><strong>Email</strong></td><td><span><a href="mailto:alex.garcia@example.com">alex.garcia@example.com</a></em></td></tr>
<tr><td><strong>Móvil</strong></td><td><span>600123456</em></td></tr>
<tr><td><strong>Mensaje (Backline, Notas..)</strong></td><td><em>Form field was not completed.</em></td></tr>
</tbody></table>
`;

const SAMPLE_CANCELLED_DISCOUNT_HTML = `
Lo sentimos, pero nuestros sistemas han cancelado tu solicitud de reserva de sala. Todos los detalles te los indicamos a continuación:
<h3>Detalles</h3><table><tbody>
<tr><td><strong>ID de Reserva</strong></td><td><span>27459</em></td></tr>
<tr><td><strong>ID de Sala</strong></td><td><span>12</em></td></tr>
<tr><td><strong>Sala</strong></td><td><span>Sala 7 Marquee (Londres)</em></td></tr>
</tbody></table><table><tbody>
<tr><td><strong>Día reservado</strong></td><td><span>19 Noviembre 2026</em></td></tr>
<tr><td><strong>De (hora)</strong></td><td><span>19:00</em></td></tr>
<tr><td><strong>A (hora)</strong></td><td><span>22:00</em></td></tr>
<tr><td><strong>Precio</strong></td><td><strong>60&#8364;</strong></td></tr>
<tr><td><strong>Forma de Pago</strong></td><td><span>En instalaciones</em></td></tr>
<tr><td><strong>Total</strong></td><td><strong>48&#8364;</strong></td></tr>
<tr><td><strong>Descuento total</strong></td><td><strong>-&nbsp;12&#8364;</strong></td></tr>
</tbody></table>
<h3>Datos de Reserva</h3><table><tbody>
<tr><td><strong>Nombre</strong></td><td><span>Alex</em></td></tr>
<tr><td><strong>Apellidos</strong></td><td><span>García López</em></td></tr>
<tr><td><strong>Mensaje (Backline, Notas..)</strong></td><td><span>Necesitamos 2 micros extra</em></td></tr>
</tbody></table>
`;

test('parseSpanishDate parses Spanish month names and ISO dates', () => {
  assert.equal(parseSpanishDate('22 Noviembre 2026'), '2026-11-22');
  assert.equal(parseSpanishDate('08 Octubre 2026'), '2026-10-08');
  assert.equal(parseSpanishDate('5 de Enero de 2027'), '2027-01-05');
  assert.equal(parseSpanishDate('2026-12-18'), '2026-12-18');
});

test('classifyBonzoEmailStatus distinguishes all 4 real Bonzo states', () => {
  assert.equal(
    classifyBonzoEmailStatus('Tu solicitud de reserva de sala ha sido aprobada.', ''),
    'approved'
  );
  assert.equal(
    classifyBonzoEmailStatus('Tu solicitud de reserva de sala ha sido enviada', ''),
    'pending'
  );
  assert.equal(
    classifyBonzoEmailStatus('Tu solicitud de reserva de sala ha sido cancelada.', ''),
    'cancelled'
  );
  assert.equal(
    classifyBonzoEmailStatus('Tu solicitud de reserva de sala ha sido rechazada.', ''),
    'rejected'
  );
});

test('parseBonzoEmail extracts all fields from real approved DOPBSP HTML', () => {
  const booking = parseBonzoEmail({
    messageId: 'msg-123',
    subject: 'Tu solicitud de reserva de sala ha sido aprobada.',
    body: SAMPLE_APPROVED_HTML,
  });

  assert.equal(booking.status, 'approved');
  assert.equal(booking.reservationId, '27755');
  assert.equal(booking.roomId, '7');
  assert.equal(booking.roomName, 'Sala 2 Canciller (Madrid)');
  assert.equal(booking.dateIso, '2026-11-22');
  assert.equal(booking.startTime, '19:00');
  assert.equal(booking.endTime, '21:00');
  assert.equal(booking.startLocalDateTime, '2026-11-22T19:00:00');
  assert.equal(booking.endLocalDateTime, '2026-11-22T21:00:00');
  assert.equal(booking.total, '32€');
  assert.equal(booking.paymentMethod, 'En instalaciones');
  assert.equal(booking.customer.fullName, 'Alex García López');
  assert.equal(booking.customer.phone, '600123456');
  assert.equal(booking.notes, '');
});

test('parseBonzoEmail extracts discounts, custom notes, and cancelled status', () => {
  const booking = parseBonzoEmail({
    subject: 'Tu solicitud de reserva de sala ha sido cancelada.',
    body: SAMPLE_CANCELLED_DISCOUNT_HTML,
  });

  assert.equal(booking.status, 'cancelled');
  assert.equal(booking.reservationId, '27459');
  assert.equal(booking.roomName, 'Sala 7 Marquee (Londres)');
  assert.equal(booking.total, '48€');
  assert.equal(booking.discount, '- 12€');
  assert.equal(booking.notes, 'Necesitamos 2 micros extra');
});

test('parseBonzoEmail handles midnight end time (24:00 -> next day 00:00)', () => {
  const html = SAMPLE_APPROVED_HTML.replace('21:00', '24:00');
  const booking = parseBonzoEmail({
    subject: 'Tu solicitud de reserva de sala ha sido aprobada.',
    body: html,
  });

  assert.equal(booking.startLocalDateTime, '2026-11-22T19:00:00');
  assert.equal(booking.endLocalDateTime, '2026-11-23T00:00:00');
});

test('buildCalendarEventResource builds valid Calendar v3 payload with band & attendees', () => {
  const booking = parseBonzoEmail({
    messageId: 'msg-123',
    subject: 'Tu solicitud de reserva de sala ha sido aprobada.',
    body: SAMPLE_APPROVED_HTML,
  });

  const event = buildCalendarEventResource(booking, {
    bandName: 'Los Rockers',
    attendees: ['bateria@example.com', 'bajo@example.com'],
    timeZone: 'Europe/Madrid',
  });

  assert.equal(event.summary, 'Ensayo - Sala 2 Canciller (Madrid) (Los Rockers)');
  assert.equal(event.start.dateTime, '2026-11-22T19:00:00');
  assert.equal(event.start.timeZone, 'Europe/Madrid');
  assert.equal(event.end.dateTime, '2026-11-22T21:00:00');
  assert.match(event.location, /Calle Bruselas 5D/);
  assert.match(event.description, /ID de Reserva: #27755/);
  assert.equal(event.attendees.length, 2);
  assert.equal(event.extendedProperties.private.bonzoReservationId, '27755');
});

test('room lookup enforces strict default priority 2 -> 7 -> 8 -> 5 -> 6 without unlisted fallbacks', () => {
  assert.equal(resolveRoom('7')?.shortName, 'Sala 7 Marquee');
  assert.equal(resolveRoom('canciller')?.number, 2);
  assert.equal(resolveRoom('The Cavern')?.number, 1);

  const defaultCandidates = getCandidateRooms();
  assert.deepEqual(
    defaultCandidates.map((r) => r.number),
    [2, 7, 8, 5, 6]
  );

  // Salas no incluidas en la prioridad (1, 3, 4, 9) no se intentan por defecto
  for (const excluded of [1, 3, 4, 9]) {
    assert.equal(
      defaultCandidates.some((r) => r.number === excluded),
      false
    );
  }

  // Si se pide explícitamente una sala concreta, sí se selecciona
  const explicitSala9 = getCandidateRooms('9');
  assert.equal(explicitSala9.length, 1);
  assert.equal(explicitSala9[0].number, 9);
});

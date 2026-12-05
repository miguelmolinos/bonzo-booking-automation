/**
 * Catálogo de salas de Bonzo Locales de Ensayo (Las Rozas de Madrid - Európolis).
 *
 * Cada sala en la página principal abre un modal Easy Modal (`span.eModal-<modalIndex>` -> `#eModal-<modalIndex>`)
 * que embebe un calendario Pinpoint Booking System (`#DOPBSPCalendar<calendarId>`).
 * El script de Playwright detecta el `calendarId` dinámicamente desde el DOM del modal,
 * usando `knownCalendarId` únicamente como referencia/fallback.
 */
export const BONZO_LOCATION = {
  name: 'Bonzo Locales de Ensayo',
  address: 'Bonzo Locales de Ensayo, Calle Bruselas 5D, Polígono Industrial Európolis, 28232 Las Rozas de Madrid',
  phone: '918 311 991',
  email: 'info@bonzolocalesdeensayo.com',
  website: 'https://www.bonzolocalesdeensayo.com/',
};

export const ROOMS = [
  {
    number: 1,
    slug: 'sala-1-the-cavern',
    name: 'Sala 1 | The Cavern | Liverpool',
    shortName: 'Sala 1 The Cavern',
    modalIndex: 1,
    knownCalendarId: 6,
    hourlyRateEur: 15,
    sizeSqm: 15,
    bookingMode: 'hourly',
    aliases: ['1', 'sala 1', 'sala1', 'cavern', 'the cavern', 'liverpool'],
  },
  {
    number: 2,
    slug: 'sala-2-canciller',
    name: 'Sala 2 | Canciller | Madrid',
    shortName: 'Sala 2 Canciller',
    modalIndex: 2,
    knownCalendarId: 7,
    hourlyRateEur: 16,
    sizeSqm: 18,
    bookingMode: 'hourly',
    aliases: ['2', 'sala 2', 'sala2', 'canciller'],
  },
  {
    number: 3,
    slug: 'sala-3-fillmore',
    name: 'Sala 3 | Fillmore | San Francisco',
    shortName: 'Sala 3 Fillmore',
    modalIndex: 3,
    knownCalendarId: 8,
    hourlyRateEur: 25,
    sizeSqm: 42,
    bookingMode: 'hourly',
    aliases: ['3', 'sala 3', 'sala3', 'fillmore', 'san francisco'],
  },
  {
    number: 4,
    slug: 'sala-4-olympia',
    name: 'Sala 4 | Olympia | Paris',
    shortName: 'Sala 4 Olympia',
    modalIndex: 4,
    knownCalendarId: 9,
    hourlyRateEur: 16,
    sizeSqm: 14,
    bookingMode: 'hourly',
    aliases: ['4', 'sala 4', 'sala4', 'olympia', 'paris'],
  },
  {
    number: 5,
    slug: 'sala-5-rock-ola',
    name: 'Sala 5 | Rock Ola | Madrid',
    shortName: 'Sala 5 Rock Ola',
    modalIndex: 5,
    knownCalendarId: 10,
    hourlyRateEur: 15,
    sizeSqm: 14,
    bookingMode: 'hourly',
    aliases: ['5', 'sala 5', 'sala5', 'rock ola', 'rockola'],
  },
  {
    number: 6,
    slug: 'sala-6-whisky-a-go-go',
    name: 'Sala 6 | Whisky a Go Go | Los Ángeles',
    shortName: 'Sala 6 Whisky a Go Go',
    modalIndex: 6,
    knownCalendarId: 11,
    hourlyRateEur: 15,
    sizeSqm: 14,
    bookingMode: 'hourly',
    aliases: ['6', 'sala 6', 'sala6', 'whisky', 'whisky a go go', 'los angeles'],
  },
  {
    number: 7,
    slug: 'sala-7-marquee',
    name: 'Sala 7 | Marquee | Londres',
    shortName: 'Sala 7 Marquee',
    modalIndex: 7,
    knownCalendarId: 12,
    hourlyRateEur: 20,
    sizeSqm: 18,
    bookingMode: 'hourly',
    aliases: ['7', 'sala 7', 'sala7', 'marquee', 'londres'],
  },
  {
    number: 8,
    slug: 'sala-8-apollo',
    name: 'Sala 8 | Apollo | New York',
    shortName: 'Sala 8 Apollo',
    modalIndex: 8,
    knownCalendarId: 13,
    hourlyRateEur: 20,
    sizeSqm: 20,
    bookingMode: 'hourly',
    aliases: ['8', 'sala 8', 'sala8', 'apollo', 'new york'],
  },
  {
    number: 9,
    slug: 'sala-9-john-bonham',
    name: 'Sala 9 | John Bonham',
    shortName: 'Sala 9 John Bonham',
    modalIndex: 9,
    knownCalendarId: null,
    dailyRateEur: 350,
    sizeSqm: 91,
    bookingMode: 'daily',
    aliases: ['9', 'sala 9', 'sala9', 'bonham', 'john bonham'],
  },
];

/**
 * Resuelve una sala a partir de su número (1..9) o nombre parcial (p.ej. "Canciller", "Sala 7").
 * @param {string|number} query
 */
export function resolveRoom(query) {
  if (query === undefined || query === null || String(query).trim() === '') {
    return null;
  }
  const normalized = normalizeText(String(query));
  return (
    ROOMS.find(
      (r) =>
        String(r.number) === normalized ||
        normalizeText(r.name).includes(normalized) ||
        r.aliases.some((alias) => normalizeText(alias) === normalized || normalized.includes(normalizeText(alias)))
    ) || null
  );
}

export const DEFAULT_ROOM_PRIORITY = '2,7,8,5,6';

/**
 * Devuelve la lista ordenada de salas candidatas según preferencia o prioridad por defecto.
 * Por defecto prueba ÚNICAMENTE las salas en orden estricto: 2 -> 7 -> 8 -> 5 -> 6.
 * Si ninguna de esas salas está disponible, no intenta otras salas no autorizadas (1, 3, 4, 9).
 * @param {string|number|undefined} preferredRoom
 * @param {string|undefined} priorityCsv
 */
export function getCandidateRooms(preferredRoom, priorityCsv = DEFAULT_ROOM_PRIORITY) {
  if (preferredRoom) {
    const exact = resolveRoom(preferredRoom);
    if (!exact) {
      const valid = ROOMS.map((r) => `${r.number} (${r.shortName})`).join(', ');
      throw new Error(`Sala no reconocida: "${preferredRoom}". Opciones válidas: ${valid}`);
    }
    return [exact];
  }

  const order = String(priorityCsv || DEFAULT_ROOM_PRIORITY)
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n));

  const prioritized = [];
  for (const num of order) {
    const room = ROOMS.find((r) => r.number === num);
    if (room && !prioritized.some((p) => p.number === room.number)) {
      prioritized.push(room);
    }
  }

  if (prioritized.length === 0) {
    throw new Error('La lista de prioridad de salas (BONZO_ROOM_PRIORITY) está vacía o no contiene salas válidas.');
  }

  return prioritized;
}

function normalizeText(value) {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

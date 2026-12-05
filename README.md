# Automatización de Reservas — Bonzo Locales de Ensayo + Google Calendar

Automatización completa de extremo a extremo para reservar salas en **[Bonzo Locales de Ensayo](https://www.bonzolocalesdeensayo.com/)** (Las Rozas de Madrid, Polígono Industrial Európolis) y crear automáticamente el evento en **Google Calendar** en cuanto llega el correo de aprobación a **Gmail**.

---

## Hallazgos clave verificados en producción

Antes de diseñar la solución se inspeccionaron tanto el portal web real de Bonzo como los correos reales de `info@bonzolocalesdeensayo.com`:

1. **Motor de reservas del portal**: WordPress + **Easy Modal** (`span.eModal-1`..`span.eModal-9` → `#eModal-1`..`#eModal-9`) + **Pinpoint Booking System (DOPBSP)** (`#DOPBSPCalendar<id>`).
2. **Formulario de reserva separado en 5 campos**:
   - `Nombre` (`#DOPBSPCalendar-form-field<id>_1`)
   - `Apellidos` (`#DOPBSPCalendar-form-field<id>_2`)
   - `Email` (`#DOPBSPCalendar-form-field<id>_3`)
   - `Móvil` (`#DOPBSPCalendar-form-field<id>_4`)
   - `Mensaje (Backline, Notas..)` (`#DOPBSPCalendar-form-field<id>_5`)
3. **Aprobación asíncrona (clave para la arquitectura)**:
   Las reservas con *"Pago en instalaciones"* **no se confirman al instante**. Bonzo envía primero:
   - `Tu solicitud de reserva de sala ha sido enviada` *(pendiente de validación manual)*
   y minutos u horas después (pueden pasar 3–5 horas) envía uno de los correos definitivos:
   - `Tu solicitud de reserva de sala ha sido aprobada.` → **Crear evento en Google Calendar**
   - `Tu solicitud de reserva de sala ha sido cancelada.` → **Marcar como `[CANCELADO]` o eliminar el evento**
   - `Tu solicitud de reserva de sala ha sido rechazada.` → **Ignorar sin crear evento**
4. **Verificación del correo electrónico**:
   Asegúrate de que `BONZO_EMAIL` (en `.env` o en los **Secrets** de GitHub Actions) coincida exactamente con la cuenta de Gmail donde instalas el sincronizador con Google Calendar.

---

## Arquitectura recomendada (desacoplada en 2 componentes)

Dado que la aprobación de Bonzo es asíncrona, **desacoplar la reserva web de la sincronización Gmail → Calendar** evita que el navegador quede bloqueado esperando horas y garantiza que el evento se cree siempre que llegue el correo, incluso si un día reservas manualmente desde el móvil.

```mermaid
flowchart LR
    U["Usuario (CLI: fecha, hora inicio/fin, sala opcional)"] --> B["1. Bot Web Playwright\n(src/book-room.mjs)"]
    B --> W["bonzolocalesdeensayo.com\n(Easy Modal + DOPBSP)"]
    W -. "Correo 1: solicitud enviada (pendiente)" .-> G["Gmail\n(info@bonzolocalesdeensayo.com)"]
    W -. "Correo 2: solicitud aprobada / cancelada" .-> G
    G --> S["2. Sincronizador Gmail -> Calendar\nOpción A: Google Apps Script (Trigger 5 min, 0€)\nOpción B: Node.js API (src/sync-gmail-calendar.mjs)"]
    S --> C["Google Calendar\nEvento 'Ensayo - Sala X' + Invitados"]
```

### ¿Qué opción elegir para el Componente 2 (Gmail → Calendar)?

| Característica | Opción A: Google Apps Script (`apps-script/BonzoCalendarSync.gs`) **(Recomendada)** | Opción B: Node.js (`src/sync-gmail-calendar.mjs`) |
| --- | --- | --- |
| Coste e infraestructura | **0 €/mes**, 100% serverless dentro de tu cuenta Google | Requiere tu PC encendido, servidor o cron |
| Credenciales OAuth | **Ninguna** (autorización en 1 clic en `script.google.com`) | Requiere proyecto en Google Cloud Console + `google-oauth-client.json` |
| Idempotencia | Etiqueta Gmail `Bonzo/Procesado` + `event.setTag('bonzoReservationId')` | Etiqueta Gmail `Bonzo/Procesado` + `extendedProperties.private` |
| Gestión de cancelaciones | Sí (`[CANCELADO]` o borrado automático) | Sí (`[CANCELADO]` o borrado automático) |

---

## Estructura del proyecto

```text
bonzo-booking-automation/
├── config/rooms.mjs               # Catálogo de las 9 salas de Bonzo y prioridad de búsqueda
├── src/
│   ├── book-room.mjs              # Automatización Playwright (Easy Modal + DOPBSP)
│   ├── email-parser.mjs           # Parser HTML exacto para los 4 tipos de correo de Bonzo
│   ├── sync-gmail-calendar.mjs    # Sincronizador Node.js (Gmail API + Calendar API)
│   ├── google-auth.mjs            # Asistente OAuth2 local (solo Opción B)
│   └── cli.mjs                    # CLI unificado (`book`, `sync`, `book-and-watch`)
├── apps-script/
│   └── BonzoCalendarSync.gs       # Sincronizador serverless listo para copiar en script.google.com
├── test/
│   └── email-parser.test.mjs      # Tests unitarios sobre correos reales de Bonzo
├── .env.example                   # Plantilla de configuración
└── package.json
```

---

## Despliegue y configuración paso a paso

### 1. Instalar el Bot de Reserva Web (Playwright)

```bash
cd bonzo-booking-automation
npm install
npx playwright install chromium
cp .env.example .env
```

Edita `.env` con tus datos reales (`BONZO_FIRST_NAME`, `BONZO_LAST_NAME`, `BONZO_EMAIL`, `BONZO_PHONE`, `BAND_NAME`, `BAND_ATTENDEES`).

### 2. Desplegar el Sincronizador Gmail → Google Calendar

#### Opción A (Recomendada): Google Apps Script (2 minutos, 0 €)
1. Abre **[script.google.com](https://script.google.com/)** con la cuenta de Gmail donde recibes los correos de Bonzo.
2. Pulsa **Nuevo proyecto** y renómbralo a `Bonzo Calendar Sync`.
3. Borra el contenido inicial y pega completo el archivo `apps-script/BonzoCalendarSync.gs`.
4. En el menú izquierdo **Configuración del proyecto (⚙️)**, marca la zona horaria **`Europe/Madrid`**.
5. Ajusta en `CONFIG` tus preferencias (`BAND_NAME`, `BAND_ATTENDEES`, `SEND_INVITES`).
6. Selecciona la función `probarEnDryRun` arriba y pulsa **Ejecutar** (acepta los permisos de Gmail y Calendar). Comprueba en el **Registro de ejecución** que detecta tus correos reales sin modificar nada.
7. Selecciona `instalarTriggerCada5Min` y pulsa **Ejecutar** una sola vez. A partir de ese momento, cada correo de reserva aprobada creará automáticamente el evento en Google Calendar en menos de 5 minutos.

#### Opción B (Alternativa): Node.js con Google Cloud OAuth2
1. En [Google Cloud Console](https://console.cloud.google.com/), crea un proyecto y habilita **Gmail API** y **Google Calendar API**.
2. Configura la pantalla de consentimiento OAuth (añádete como usuario de prueba) y crea un **ID de cliente OAuth → Aplicación de escritorio**.
3. Descarga el JSON como `credentials/google-oauth-client.json`.
4. Ejecuta la autorización inicial una vez:
   ```bash
   npm run auth
   ```
5. Prueba el sincronizador en modo simulación:
   ```bash
   node src/sync-gmail-calendar.mjs --once --dry-run
   ```

---

## Uso y pruebas

### 1. Ejecutar los tests unitarios (sin red ni efectos secundarios)

```bash
npm test
```

### 2. Probar la reserva web en modo seguro (`--dry-run`)

Rellena la fecha, hora y todos tus datos en `bonzolocalesdeensayo.com` y guarda una captura de pantalla en `./screenshots/` **sin pulsar "Reservar"**:

```bash
node src/cli.mjs book --date 2026-12-18 --start 19:00 --end 21:00 --room 2 --dry-run --headed
```

> **Nota sobre verificación anti-bot / CAPTCHA**: Si el portal muestra un widget CAPTCHA, el script nunca intenta eludirlo. En modo `--headed` se detiene y espera a que lo completes manualmente en la ventana abierta; en modo headless guarda una captura y termina con el error `CAPTCHA_REQUIRED`.

### 3. Realizar una reserva real

- **Sala concreta**:
  ```bash
  node src/cli.mjs book --date 2026-12-18 --start 19:00 --end 21:00 --room "Canciller" --headed
  ```
- **Búsqueda automática según tu prioridad estricta** (`Sala 2 → Sala 7 → Sala 8 → Sala 5 → Sala 6`; si ninguna de las 5 está libre, avisa y **no** reserva otras salas):
  ```bash
  node src/cli.mjs book --date 2026-12-18 --start 19:00 --end 21:00 --headed
  ```
- **Modo interactivo** (te pide fecha, horario y sala por terminal):
  ```bash
  node src/cli.mjs book
  ```
- **Todo en uno con Node.js** (intenta reservar según prioridad `2 → 7 → 8 → 5 → 6`; si ninguna está libre, te avisa sin reservar y queda igualmente pendiente en Gmail para crear el evento cuando llegue la confirmación de tu reserva manual):
  ```bash
  node src/cli.mjs book-and-watch --date 2026-12-18 --start 19:00 --end 21:00 --band "Mi Banda" --attendees "bateria@gmail.com,bajo@gmail.com"
  ```

---

## Acceso directo en el teléfono (Android e iPhone)

La carpeta `mobile/` contiene una **PWA instalable** (`index.html`, `manifest.webmanifest`, `icon.svg`, `sw.js`) con botón de reserva en 1 toque, prioridad estricta `2 → 7 → 8 → 5 → 6`, seguimiento en directo del resultado y botón rápido de respaldo manual.

### Opción 1 (Recomendada — 0 €/mes, sin PC encendido): GitHub Actions + GitHub Pages
1. Sube esta carpeta a un repositorio de GitHub (puede ser **privado** para el bot, o público para Pages gratuito).
2. En **Settings → Secrets and variables → Actions**, añade tus secretos:
   - `BONZO_FIRST_NAME`, `BONZO_LAST_NAME`, `BONZO_EMAIL`, `BONZO_PHONE`
3. En **Settings → Pages**, selecciona **Source: GitHub Actions** (se desplegará `mobile/` automáticamente mediante `.github/workflows/deploy-mobile-pwa.yml`).
4. Crea un **Fine-grained Personal Access Token** en GitHub con permiso `Actions: Read and write` solo para ese repositorio.
5. Abre tu URL de GitHub Pages en el móvil (o descarga `mobile/index.html` directamente al teléfono):
   - **Android (Chrome)**: menú `⋮` → **Instalar aplicación** / **Añadir a pantalla de inicio**.
   - **iPhone (Safari)**: botón **Compartir** → **Añadir a pantalla de inicio**.
6. Pulsa **⚙️ Config** una sola vez, introduce `usuario/repo` y tu token (se guarda solo en el `localStorage` de tu móvil) y listo.

### Opción 2 (En tu PC local / Raspberry Pi / Tailscale)
```bash
npm run mobile
```
Abre `http://<IP-de-tu-PC>:8787` en el teléfono y pulsa **Añadir a pantalla de inicio**. La app detecta automáticamente el servidor local (`/api/book`).


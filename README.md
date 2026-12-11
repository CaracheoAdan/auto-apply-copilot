# Auto-Apply Copilot

Bot de búsqueda, evaluación inteligente y postulación asistida a empleos para **LinkedIn**, **Indeed México** y **Computrabajo México**, construido con **Node.js + TypeScript**, **Playwright**, **Google Gemini AI (`@google/genai`)**, extracción real de CV PDF (`pdf-parse`), persistencia en **SQLite (`better-sqlite3`)** y un **Panel Web local** con modo **Human-in-the-loop**.

> [!IMPORTANT]
> **Freno de seguridad obligatorio:** El bot **nunca** hace clic en el botón final de enviar postulación (`Enviar solicitud` / `Submit application` / `Postularme`). Siempre resalta el botón en rojo, enfoca la ventana del navegador y pausa la ejecución para que tú revises y envíes manualmente. Tampoco evade CAPTCHAs ni verificaciones humanas.

---

## Características principales

- **Multiplataforma con sesiones aisladas:**
  - Soporta **LinkedIn**, **Indeed México** y **Computrabajo México** desde una arquitectura modular (`src/scrapers/`).
  - Cada plataforma guarda sus cookies y sesión en un perfil persistente independiente (`./user-data/<plataforma>`) mediante `launchPersistentContext`.
  - Si no se encuentra el binario de Chromium de Playwright, intenta usar automáticamente Google Chrome o Microsoft Edge instalados en el sistema.
- **Evaluación con IA basada en tu CV real:**
  - Lee tu archivo `./cv.pdf` al arrancar usando `pdf-parse` (`PDFParse`) y envía su texto completo a Gemini (`gemini-3.5-flash-lite` por defecto) con esquema JSON estructurado (`aplica`, `score`, `rol_detectado`, `razon`).
  - **Filtro estricto de afinidad y área profesional:** rechaza vacantes de otras carreras o áreas ajenas aunque mencionen herramientas genéricas como *Microsoft Office* o *Excel*.
  - **Filtro de experiencia máxima (`yearsOfExperience`):** descarta puestos que exijan más años de experiencia de los configurados (con tolerancia de +1 año en puestos afines).
  - **Control salarial:** configurable con sueldo esperado y sueldo mínimo visible (ej. $18,000 MXN objetivo y rango visible $15,000–$18,000 MXN marcado en la razón).
  - **Conservación sin descripción completa:** si una plataforma no expone el detalle completo pero el título es compatible, la vacante no se descarta automáticamente; se conserva con etiqueta para revisión manual.
- **Configuración dinámica multi-carrera:**
  - Desde el Panel Web puedes editar sin tocar código: **puestos objetivo**, **ciudades o estados**, **vacantes remotas**, **roles excluidos**, **años de experiencia**, **sueldos** y **notas del perfil** (guardado en SQLite en la tabla `bot_settings`).
- **Panel Web local (`http://127.0.0.1:3000`) — "Obsidian Studio":**
  - Arrastrar/subir `cv.pdf` y previsualizar el texto extraído.
  - Lanzar login manual por plataforma, ejecutar **Vista Previa con Gemini** o iniciar **Postulación Human-in-the-loop** por vacante individual o en lote.
  - **Botón "Detener búsqueda"** disponible en la barra superior y en el centro de mando para cancelar una tarea en curso de forma segura y cerrar el navegador abierto.
  - Cambio entre **Vista Tarjetas** y **Vista Tabla compacta**, filtros por plataforma/estado, notas de seguimiento editables por vacante y **exportación a CSV** (UTF-8 con BOM para Excel).
  - Consola de logs en vivo y modal interactivo para pausas de validación humana.
- **Comportamiento humanizado y resistencia a errores:**
  - Pausas aleatorias, escritura tecla a tecla (`keyboard.type`) y scroll suave (`src/utils/humanize.ts`), además de manejo `try/catch` por vacante para que un formulario inesperado no detenga el flujo completo.

---

## Arquitectura del proyecto

```text
auto-apply-copilot/
├── public/                     # Frontend del Panel Web (HTML + CSS tokens/components + JS vanilla)
│   ├── index.html
│   └── assets/
│       ├── tokens.css
│       ├── components.css
│       └── app.js
├── src/
│   ├── index.ts                # Orquestador CLI y lanzador del Panel Web (--ui, --login, --preview, --bot)
│   ├── config/
│   │   └── profile.ts          # Perfil base, lectura de .env y mezcla con settings en SQLite
│   ├── services/
│   │   ├── ai.service.ts       # Cliente @google/genai (JSON estructurado, filtros de área/experiencia/salario)
│   │   ├── cv.service.ts       # Lectura y extracción de texto desde ./cv.pdf (pdf-parse v2)
│   │   └── db.service.ts       # Persistencia SQLite WAL (applications, platform_sessions, bot_settings)
│   ├── scrapers/
│   │   ├── base.scraper.ts     # Contexto persistente Playwright, helpers de formulario y cancelación
│   │   ├── factory.ts          # Fábrica modular de scrapers por plataforma
│   │   ├── linkedin.scraper.ts
│   │   ├── indeed.scraper.ts
│   │   └── computrabajo.scraper.ts
│   ├── server/
│   │   └── web.server.ts       # Servidor HTTP nativo (node:http) y API REST local + exportación CSV
│   └── utils/
│       ├── humanize.ts         # Delays aleatorios, typing humano y scroll suave
│       ├── interaction.ts      # Puente unificado CLI / Web (logs, pausas HITL y cancelación)
│       └── prompt.ts           # Lectura interactiva en consola (node:readline)
├── .env.example                # Plantilla segura de variables de entorno
├── .gitignore                  # Exclusión estricta de secretos, sesiones, BD y PDFs
├── package.json
└── tsconfig.json
```

---

## Requisitos previos

- **Node.js** 22+ (probado con Node.js 24) y **npm**.
- Una **API Key de Google AI Studio** para Gemini: [https://aistudio.google.com/apikey](https://aistudio.google.com/apikey).
- Navegador Chromium de Playwright (o Google Chrome / Microsoft Edge instalados localmente).

---

## Instalación y configuración

1. **Clonar el repositorio e instalar dependencias:**

   ```bash
   git clone https://github.com/CaracheoAdan/auto-apply-copilot.git
   cd auto-apply-copilot
   npm install
   npx playwright install chromium
   ```

2. **Configurar variables de entorno (`.env`):**

   Copia `.env.example` a `.env` y completa tus datos reales:

   ```bash
   cp .env.example .env
   ```

   En Windows PowerShell:

   ```powershell
   Copy-Item .env.example .env
   ```

   Variables principales de [`.env.example`](.env.example):

   | Variable | Descripción |
   | --- | --- |
   | `GEMINI_API_KEY` | Tu clave privada de Google AI Studio |
   | `GEMINI_MODEL` | Modelo a utilizar (por defecto `gemini-3.5-flash-lite`) |
   | `CV_PATH` | Ruta al CV en PDF (por defecto `./cv.pdf`) |
   | `EXPECTED_SALARY` | Pretensión salarial mensual objetivo (ej. `18000`) |
   | `MIN_VISIBLE_SALARY` | Sueldo mínimo para conservar vacantes en vista previa (ej. `15000`) |
   | `YEARS_OF_EXPERIENCE` | Años de experiencia máxima para filtrar vacantes (ej. `2`) |
   | `EXPECTED_SALARY_TEXT` | Texto usado al rellenar formularios de expectativa salarial |
   | `CANDIDATE_PHONE` / `CANDIDATE_EMAIL` | Datos de contacto usados al autocompletar solicitudes |
   | `SEARCH_QUERIES` | Puestos separados por coma (`,`) |
   | `SEARCH_LOCATIONS` | Ciudades o estados separados por punto y coma (`;`) |
   | `PORT` | Puerto del Panel Web local (por defecto `3000`) |
   | `MAX_APPLICATIONS_PER_RUN` | Límite máximo por ejecución y plataforma |
   | `USER_DATA_DIR` | Carpeta de sesiones persistentes de Playwright (`./user-data`) |
   | `DB_PATH` | Ruta a la base de datos SQLite (`./data/applications.db`) |
   | `HEADLESS` | `false` recomendado para ver el navegador y validar envíos |

3. **Agregar tu currículum:**

   Coloca tu archivo como `cv.pdf` en la raíz del proyecto, o súbelo directamente desde el botón de CV dentro del Panel Web (`npm run ui`).

---

## Comandos disponibles

| Comando | Acción |
| --- | --- |
| `npm run ui` | Inicia el Panel Web local en `http://127.0.0.1:3000` |
| `npm start` | Abre el menú interactivo en terminal (CLI) |
| `npm run login` | Abre Chromium en modo visible para iniciar sesión en LinkedIn |
| `npm run login:indeed` | Abre Chromium en modo visible para iniciar sesión en Indeed México |
| `npm run login:computrabajo` | Abre Chromium en modo visible para iniciar sesión en Computrabajo México |
| `npm run preview` | Ejecuta vista previa con Gemini en todas las plataformas |
| `npm run bot` | Ejecuta el flujo de postulación en LinkedIn con freno Human-in-the-loop |
| `npm run typecheck` | Verifica tipado estricto de TypeScript (`tsc --noEmit`) |
| `npm run build` | Compila TypeScript a `./dist` |

---

## Flujo de uso recomendado

1. **Inicia el Panel Web:** ejecuta `npm run ui` y abre `http://127.0.0.1:3000`.
2. **Sube tu `cv.pdf` y ajusta tu búsqueda:** abre **Configurar búsqueda / carrera** para definir tus puestos objetivo, ciudades, modalidad remota, años de experiencia y rango salarial.
3. **Inicia sesión manualmente (una vez por plataforma):** usa los botones de login de LinkedIn, Indeed y Computrabajo para guardar tus cookies localmente en `./user-data/`.
4. **Previsualiza con Gemini (`Buscar y Previsualizar`):** el bot recorre las vacantes nuevas, las evalúa contra tu CV y guarda en SQLite cuáles aplican (`planeada`) y cuáles no (`descartada`), con puntaje (`0–100`), rol detectado y justificación. Si deseas interrumpir la búsqueda en cualquier momento, pulsa **Detener búsqueda**.
5. **Postula con Human-in-the-loop:** lanza la postulación sobre una vacante planeada o en lote; el bot rellena campos, sube tu `cv.pdf` si aparece `input[type="file"]`, resalta el botón final de envío en rojo y espera tu confirmación antes de enviar o cerrar.
6. **Seguimiento:** actualiza estados (`enviada`, `descartada`, etc.), agrega notas de entrevista/contacto o descarga tu historial completo en CSV.

---

## Privacidad y seguridad

Este repositorio está configurado en [`.gitignore`](.gitignore) para **nunca** subir información sensible ni sesiones privadas:

- `.env` y `.env.*` (excepto `.env.example`) -> **ignorados** (tu `GEMINI_API_KEY`, teléfono y correo reales permanecen solo en tu equipo).
- `cv.pdf` y `*.pdf` -> **ignorados** (tu currículum personal nunca se sube al repositorio).
- `user-data/` -> **ignorado** (todas tus cookies, tokens de sesión y perfiles de Chromium para LinkedIn, Indeed y Computrabajo quedan exclusivamente locales).
- `data/`, `*.db`, `*.db-wal`, `*.db-shm` -> **ignorados** (tu historial local de vacantes y notas en SQLite).
- El servidor web escucha únicamente en `127.0.0.1` (localhost).

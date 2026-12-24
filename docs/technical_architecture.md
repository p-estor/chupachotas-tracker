# Arquitectura Técnica — Chupachotas Tracker

Documentación técnica detallada de la arquitectura de software, modelos de datos, integraciones de APIs y estrategias de rendimiento de **Chupachotas Tracker** ([tracker.chupachotas.es](https://tracker.chupachotas.es)).

---

## 1. Visión General del Sistema

Chupachotas Tracker es una plataforma web de auditoría y análisis estadístico profundo de partidas de League of Legends para la región de Europa Occidental (EUW), con soporte multirregión y consulta de solo lectura a la web del SoloQ Challenge ([chupachotas.es](https://chupachotas.es)).

### Componentes Principales
1. **Frontend SPA:** Aplicación web interactiva desarrollada en **React 19 + Vite 8** (JavaScript ESNext puro / JSX).
2. **Backend API:** Servidor HTTP en **Node.js (Express)** que orquesta la resolución de identidades de Riot Games, la ingesta masiva de partidas, la sincronización de agregados históricos y la mitigación de cuotas.
3. **Caché Propia (SQLite `database.sqlite`):** Base de datos local inmutable con gestión automática de purgado para proteger el disco del servidor.
4. **Web del reto (HTTP):** `GET /api/v1/participants`, solo para saber qué PUUID no debe borrar la limpieza de caché. No se comparte ninguna base de datos.
5. **Proxy Inverso & Servidor Web:** Nginx + SSL (Certbot) + gestor de procesos PM2 en servidor VPS Linux.

---

## 2. Frontend (`/frontend`)

### 2.1 Stack y Tecnologías
- **Core:** React 19, Vite 8, React Router / HTML5 History API.
- **Lenguaje:** **JavaScript estándar (JSX)**. *(Nota de arquitectura: aunque existen tipados en devDependencies heredados de plantillas, el proyecto no utiliza TypeScript ni paso de compilación `tsc`).*
- **Cliente HTTP:** Axios.
- **Internacionalización:** `react-i18next` con diccionarios bilingües (Español / Inglés).
- **SEO Dinámico:** `react-helmet-async` para metadatos reactivos y etiquetas canónicas.
- **Estilos:** Vanilla CSS modular con tokens unificados en `tokens-tracker.css` y variables CSS semánticas (`--bg-primary`, `--accent-cyan`, `--blur-glass`, etc.).

### 2.2 Modos de Visualización y Temas
- **Tema Broadcast (Predeterminado):** Diseño optimizado para retransmisiones y análisis visual con cabecera de estadísticas, tarjetas de partidas con badges de rendimiento (MVP / ACE / Perfect), desglose de roles y gráficos de distribución.
- **Tema Pro:** Vista tabular compacta estilo terminal enfocada en densidad de datos para scouting competitivo.
- **Multi-Search (Buscador Múltiple de 5 Invocadores):**
  - Entrada multilínea compatible con el copiado directo del chat de sala de League of Legends (ej. *"Player1 joined the lobby"*).
  - Cuadrícula de 5 columnas con scouting individual instantáneo, roles preferentes, rachas y pool de campeones.
  - Selector de colas: **Ranked Solo/Duo**, **Ranked 5s (5v5)**, **Ranked Flex** y **Todas las colas**.
  - Enlace compartible mediante query params (`/multi/euw?players=...`).

### 2.3 Renderizado Progresivo en Multi-Search
Para evitar pantallas de carga bloqueantes al consultar 5 jugadores simultáneamente:
1. Se dispara en paralelo la resolución de perfil (`/api/summoner`), las 10 partidas recientes (`/api/matches?count=10&skipRanks=true`) y el pool de campeones (`/api/season-champions`).
2. En ~1.5s la columna del jugador se dibuja completamente interactiva en pantalla.
3. La sincronización profunda de partidas históricas y torneos (`/api/season-stats`) se ejecuta en segundo plano, hidratando la muestra de roles y partidas de 5v5 sin retener la interfaz del usuario.

---

## 3. Backend (`/backend`)

### 3.1 Servidor y Configuración
- **Entrypoint:** `backend/server.js` (ejecutado directamente con Node en producción y Nodemon en desarrollo).
- **Puerto predeterminado:** `5000` (mapeado por proxy inverso de Nginx en `/api/`).
- **Variables de Entorno Clave:**
  - `PORT`: Puerto de escucha del backend.
  - `RIOT_API_KEY`: Clave de producción de Riot Games (`RGAPI-...`).
  - `CHALLENGE_API_URL`: Endpoint de participantes del reto (por defecto `http://127.0.0.1:3002/api/v1/participants`).
  - `CHALLENGE_EDITIONS`: Ediciones protegidas, separadas por comas (por defecto `2026,current`).
  - `PRUNE_OK_FILE`: Marca de la última limpieza correcta (por defecto `/var/tmp/tracker-prune.ok`).

### 3.2 Esquema de Base de Datos Local (`backend/database.sqlite`)
Gestionado a través de `backend/db.js` con el driver `sqlite3` y un wrapper de Promesas propio en modo `WAL` (`busy_timeout=5000`, `synchronous=NORMAL`, `journal_size_limit=67108864`):

| Tabla | Propósito | Clave Primaria / Índices |
| :--- | :--- | :--- |
| `summoners` | Caché de perfil e icono (TTL 30 min) | `riot_id` (región:nombre:tag) |
| `matches` | JSON inmutable con detalles de partida | `match_id` |
| `summoner_directory` | Directorio de autocompletado y participantes indexados | `riot_id`, índice por `game_name` y `puuid` |
| `player_ranks` | Caché rápida de rangos de invocadores | `puuid` |
| `player_season_matches` | Índice compacto fila por fila de partidas Season 2026 (sin JSONs pesados) | `(puuid, match_id)` |
| `player_season_champions` | Caché de agregados anuales completos de campeones (TTL 6h) | `puuid` |

### 3.3 Integración con Riot Games API
El backend opera con una **Production API Key** (límite de 500 peticiones / 10s y 30.000 peticiones / 10 min):
- **Account-v1 (`/riot/account/v1/accounts/by-riot-id/...`):** Resolución de Riot ID (`GameName#TagLine`) a `puuid`.
- **Summoner-v4 (`/lol/summoner/v4/summoners/by-puuid/...`):** Nivel e icono de perfil.
- **League-v4 (`/lol/league/v4/entries/by-puuid/...`):** Rangos clasificatorios (SoloQ, Flex SR).
- **Match-v5 (`/lol/match/v5/matches/...`):**
  - Consulta de IDs de partidas por timestamp (`startTime=1767830400` para Season 2026).
  - Descarga concurrente acotada mediante `matchLimiter(8)` (`fetchMatchesConcurrently`), mientras `League-V4` queda serializado mediante `leagueLimiter(1)` (`maxQueue=50`, `queueTimeoutMs=2000`) con circuit breaker (`429`/`503`/`504`) y corte temprano ante desconexiones de cliente `499` (`trackClientDisconnect`).

### 3.4 Sincronizador de Agregados Anuales de Campeones (`/api/season-champions`)
Debido a que la API `Match-V5` de Riot purga el historial detallado tras ~4 meses de retención (impidiendo calcular estadísticas de jugadores que jugaron cientos de partidas en los primeros meses del año):
- El backend implementa un extractor de streaming SSR (`extractOpggChampionStatsFromHtml`).
- Realiza peticiones concurrentes a las páginas públicas de OP.GG para `all`, `SOLORANKED` y `FLEXRANKED`.
- Parsea el stream reactivo de Next.js (`self.__next_f.push`) recuperando el objeto de analíticas anuales `my_champion_stats`.
- Normaliza las claves de campeones a estándares de Data Dragon (ej. `MonkeyKing`, `JarvanIV`) y almacena el resultado en `player_season_champions` con un TTL de 6 horas.
- **Partidas 5v5 (Ranked 5s / Clash):** Se calculan siempre de forma nativa desde `Match-V5` local sobre `queueId=710/700/720`, garantizando estadísticas 100% precisas para scrims y torneos.

---

## 4. Estrategia de SEO y Crawling

El backend detecta de forma transparente a los bots de motores de búsqueda (`Googlebot`, `Bingbot`, etc.) mediante inspección del `User-Agent`:
1. **Inyección SSR Semántica:** El servidor inyecta en el HTML estático un `<main>` accesible con encabezados `<h1>`/`<h2>`, resumen de perfil, rangos y últimas partidas antes de responder al bot, resolviendo los problemas de indexación *"Rastreada: actualmente sin indexar"*.
2. **Protección de Cuota y Recursos:** Para los bots, las llamadas directas a Riot se restringen a un máximo de 8 partidas y no se indexan participantes masivos en el directorio, garantizando tiempos de respuesta ultrarrápidos y protegiendo el almacenamiento en disco.

---

## 5. Operaciones y Mantenimiento del Servidor (VPS)

- **Servicios:**
  - PM2 gestiona el proceso `rift-tracker-backend` con auto-reinicio ante fallos (`pm2 restart rift-tracker-backend --update-env`).
  - Nginx redirige el tráfico HTTPS hacia el frontend compilado en `/var/www/tracker/` y enruta `/api/` hacia `http://localhost:5000`.
- **Salvaguardas de Disco (8.7GB Bounded Storage):**
  - Auto-purgado unificado (`pruneDatabaseCache` en `backend/server.js`, cada 15 min y tras descargas con cooldown de 5 min) con topes por tabla (`matches`: 8.000, `player_season_matches`: 150.000, `summoner_directory`: 50.000, `summoners`: 5.000, `player_ranks`: 25.000 y `<30d`, `player_season_champions`: 1.500), protección *fail-closed* de PUUIDs clave (participantes del reto por HTTP, más `PROTECTED_PUUIDS_PATH` fuera de Git o `backend/protected-puuids.json`) y `db.all('PRAGMA incremental_vacuum(2000)')`.
  - Despliegue reproducible con `deploy/deploy.sh` (guarda de árbol limpio) y chequeo de solo lectura con `/usr/local/bin/tracker-health.sh` (`deploy/tracker-health.sh`).
  - La tabla `player_season_matches` almacena únicamente 12 columnas primitivas por participante, permitiendo conservar todo el año de partidas clasificatorias con un consumo marginal de almacenamiento.

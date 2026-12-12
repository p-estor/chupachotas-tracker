# Registro General de Problemas y Soluciones (Troubleshooting Log)

Este documento registra problemas técnicos generales, bugs encontrados en producción y decisiones arquitectónicas que no encajan en categorías específicas (como SEO).

## 1. Iconos de perfil de jugador rotos (404 Not Found)
* **El Problema:** Jugadores con iconos nuevos (ej. nueva skin de Orianna) no cargaban su imagen de perfil, mostrando un recuadro roto en el frontend.
* **La Solución:** La constante \DDRAGON_VERSION\ en \rontend/src/constants.js\ estaba desactualizada (\16.13.1\). Se actualizó manualmente a la versión más reciente de la API de Riot (\16.18.1\) para volver a enlazar con el CDN correcto.

## 2. Estadísticas falsas en la pestaña ARAM
* **El Problema:** El dashboard de ARAM mostraba datos inventados (estadísticas *hardcodeadas* con \Math.max\) porque la API original del backend no mapeaba los datos reales de ARAM (Pentakills, Curación total, Poro Snax, etc.). Además, el usuario prefería integrar ARAM como un filtro más en lugar de una pestaña gigante aislada.
* **La Solución:** 
  1. Se modificó \ackend/server.js\ para inyectar en \playerStats\ los datos reales extraídos del objeto \challenges\ de la API de Riot.
  2. Se purgó la tabla \matches\ de SQLite en producción (\DELETE FROM matches;\) para forzar la re-descarga de partidas con el nuevo esquema de datos.
  3. Se rediseñó la UI en React eliminando la pestaña superior de ARAM y restaurando el filtro de cola lateral ("ARAM") en todos los componentes y temas.

## 3. Caída del servidor por falta de espacio (No space left on device)
* **El Problema:** El 24 de Septiembre, el disco del VPS (8.7GB) llegó al 100% de capacidad. La causa principal era la base de datos \ackend/database.sqlite\, que había crecido hasta 1.4GB cacheando miles de partidas, bloqueando operaciones de Nginx y NPM.
* **La Solución:** Se purgó la caché oculta de NPM (\m -rf /root/.npm/*\) liberando ~500MB de urgencia para mantener el servidor operativo. 
* **Acción requerida a futuro:** Ampliar el disco del VPS o implementar un *cronjob* que purgue partidas antiguas de SQLite.

## 4. Llenado recurrente de disco por rastreo de Googlebot (150 partidas por perfil) y compactación de SQLite
* **El Problema:** El 17 de Octubre el disco de 8.7GB volvió a llenarse al 100% (`database.sqlite` llegó a 2.4GB con 55.286 partidas y 420.506 registros en `summoner_directory`), causando errores de búsqueda (`SQLITE_FULL`). Los logs de Nginx revelaron que Googlebot estaba visitando cientos de perfiles del sitemap, ejecutando el bundle de React y disparando peticiones a `/api/matches?count=150&queue=all` que descargaban y guardaban miles de partidas de desconocidos durante toda la noche.
* **La Solución:**
  1. En `backend/server.js` (`/api/matches`), se detecta si el `User-Agent` es un bot/crawler (`Googlebot`, `Bingbot`, etc.). Para bots, se limita `count` a un máximo de 8 partidas, se desactiva `forceRefresh`, se evita indexar participantes en `summoner_directory` y se limita la descarga de partidas no cacheadas a un máximo de 2 para responder de inmediato sin timeouts (`499`) ni inflar el disco.
  2. Se añadió auto-purgado periódico en `backend/server.js` para mantener la caché acotada (~10.000-25.000 partidas recientes) y se compactó `database.sqlite` en el VPS, recuperando ~2GB de espacio libre en `/dev/vda1`.

## 5. Multi-Search lento (~1 min) y muestra limitada a 20 partidas frente a toda la Season en OP.GG
* **El Problema:** Al buscar 5 jugadores en el Multi-Search, la carga tardaba alrededor de 1 minuto y las estadísticas de campeones/roles solo reflejaban las últimas 20 partidas en lugar de toda la Season clasificatoria actual como hace OP.GG. La causa era un delay secuencial fijo de `1200ms` por partida en `backend/server.js` y la ejecución en serie de los 5 perfiles en `frontend/src/App.jsx`, heredados de cuando se asumía una API Key de desarrollo (100 req/2min).
* **La Solución:**
  1. **Concurrencia con Production API Key (500 req/10s, 30.000 req/10min):** Se reemplazó la descarga secuencial con `1200ms` de espera por `fetchMatchesConcurrently` en `backend/server.js` (lotes paralelos de 15–20 peticiones simultáneas) y se paralelizó la búsqueda de los 5 jugadores en `executeMultiSearch` (`Promise.all`) junto con `?skipRanks=true` para las partidas recientes del Multi-Search.
  2. **Índice compacto de toda la Season 2026 (`player_season_matches`):** Se creó la tabla `player_season_matches` en `backend/db.js` y el endpoint `GET /api/season-stats/:region/:puuid`, que obtiene todos los IDs de clasificatorias de la Season 2026 (`startTime=1767830400&type=ranked`), indexa a los 10 participantes de cada partida descargada ocupando pocos bytes por fila (sin inflar el disco de 8.7GB con JSONs completos antiguos) y alimenta tanto el Multi-Search como las estadísticas de campeones del perfil individual.
  3. **Sincronización de agregados completos del año (`player_season_champions`):** La API `Match-V5` de Riot purga el historial detallado de partidas de meses anteriores (~4 meses de retención), por lo que jugadores con más de 400 partidas desde enero solo conservaban ~113 partidas detalladas en Riot (ej. `xKai#UwU` mostraba 63 partidas con Briar frente a las 165 reales del año). Se añadió la tabla `player_season_champions` en `backend/db.js` y el endpoint `GET /api/season-champions/:region/:puuid` en `backend/server.js`, que extrae y cachea (TTL 6h) los agregados anuales completos por cola (`all`, `solo`, `flex`) desde el stream SSR de OP.GG (`my_champion_stats`), manteniendo el cálculo propio sobre `Match-V5` para `Ranked 5s (5v5)` (`queue=710`).

## 6. Optimización de Multi-Search a ~2s: Renderizado Progresivo e Hidratación en Segundo Plano
* **El Problema:** Al buscar 5 invocadores sin cachear, la interfaz tardaba ~30 segundos en renderizar la cuadrícula. La causa era que `executeMultiSearch` esperaba simultáneamente (`Promise.all`) a que `season-stats` descargara decenas de partidas de Riot por cada uno de los 5 jugadores antes de pintar las columnas.
* **La Solución:**
  1. **Renderizado Progresivo en React (`frontend/src/App.jsx`):** La columna de cada jugador se pinta de inmediato (~1.5s - 2s) en cuanto responden las 10 partidas recientes (`/api/matches`) y la tabla anual de campeones (`/api/season-champions`).
  2. **Hidratación en segundo plano:** La petición a `/api/season-stats` se desacopló para ejecutarse asíncronamente en background, actualizando de forma no bloqueante el desglose de roles y las partidas de Ranked 5s sin retener el spinner.
  3. **Caché en memoria y descarga acotada:** En `backend/server.js`, `/api/season-stats` prioriza todas las partidas de `queue=710` (Ranked 5s) y descarga en paralelo únicamente un lote de 35 partidas recientes para el cálculo de roles y rachas, almacenando un TTL de 10 minutos (`seasonSyncTimestamps`) para responder en <5ms en búsquedas repetidas.

## 7. Auditoría Integral de Seguridad y Blindaje Preventivo de `.gitignore`
* **El Problema:** Necesidad de verificar exhaustivamente si credenciales de Riot Games API (`RGAPI-`), tokens de sincronización o bases de datos SQLite habían quedado expuestas en el árbol de trabajo, ramas remotas o en el historial completo de Git.
* **La Solución y Hallazgos:**
  1. **Auditoría de historial y blobs:** Se analizaron los 98 commits del repositorio y los 344 blobs del almacén de objetos de Git. Veredicto: **Totalmente Limpio** (0 credenciales reales commiteadas en la historia del proyecto). Los únicos registros encontrados correspondían a los placeholders de documentación `YOUR_RIOT_API_KEY_HERE` (commit `7f0af33`) y `"tu_riot_api_key_oficial"` (commit `9cf2254`).
  2. **Blindaje de `.gitignore`:** Se corrigieron holguras críticas en la raíz del proyecto para evitar fugas futuras mediante `git add .`:
     - Variables de entorno: comodín `.env*` permitiendo exclusivamente `!.env.example`.
     - Bases de datos: comodines `*.db`, `*.sqlite`, `*-wal` y `*-shm`.
     - Scripts temporales y de debug: `test-*`, `test_*`, `check_*`, `fix_*`, `scratch/`, `botseo*`, etc.
     - Documentación interna de agentes: `.agents/`, `AGENTS.md`, `memoria.md` y `[Cc][Ll][Aa][Uu][Dd][Ee].[Mm][Dd]`.

## 8. Error 401 Unauthorized y Búsquedas Bloqueadas tras Actualización de Clave
* **El Problema:** Al actualizar la Riot API Key, las búsquedas comenzaron a tardar minutos o a fallar por completo con `Failed to retrieve match history`. Los logs de PM2 revelaron `Status: 401 Data: { status: { message: 'Forbidden', status_code: 401 } }` y errores `SQLITE_CANTOPEN` en la base de datos de soloq-challenge.
* **Causa Raíz:**
  1. **Falta de salto de línea en `.env`:** Al sincronizar el `.env`, la línea `RIOT_API_KEY=RGAPI-...` no contenía un salto de línea final (`\n`), lo que provocó que la siguiente variable de entorno se concatenara al final de la propia clave (`RGAPI-...CHALLENGE_DB_PATH=...`), invalidando la autenticación contra los servidores de Riot.
  2. **Bloqueo en el event loop de SQLite:** Al fallar la apertura de `challengeDb` (`SQLITE_CANTOPEN` por ruta inexistente en el fallback por defecto), las llamadas a `challengeDb.get(...)` quedaban encoladas indefinidamente sin invocar el callback de la Promesa, congelando las búsquedas de invocadores hasta el timeout de HTTP.
* **La Solución:**
  1. Se formateó con saltos de línea estrictos el archivo `.env` tanto en local como en producción (`/root/rift-tracker/backend/.env`), verificando la respuesta directa de Riot con `HTTP 200 OK`.
  2. En `backend/server.js`, se añadieron candidatos automáticos para ubicar la base de `dev.db` (`/root/chupachotas-soloq/dev.db`), se introdujo la bandera `challengeDbConnected`, y se envolvió la consulta en un temporizador de seguridad (*fail-safe* de 300ms) para que la búsqueda de invocadores continúe al instante sin bloquearse jamás si la base externa no está disponible.

## 9. Fallo al buscar Riot IDs con espacios dentro del TagLine o caracteres invisibles bidi (ej. `The6Caco6Daemon6 #七草 ナズ`)
* **El Problema:** El tracker devolvía `404 Summoner not found` al buscar jugadores cuyo `tagLine` contiene espacios internos y caracteres CJK (ej. `The6Caco6Daemon6 #七草 ナズ`) o al pegar nombres copiados desde el cliente de LoL.
* **Causa Raíz:**
  1. En `parseMultiSearchInput` (`frontend/src/App.jsx`), se ejecutaba `.split(/\s+/)[0]` sobre el `tagLine`, truncando `"七草 ナズ"` a `"七草"`.
  2. En el buscador individual (`handleSearch` / `performSearch` en `frontend/src/App.jsx` y `/api/summoner` en `backend/server.js`), no se limpiaban los caracteres Unicode invisibles de aislamiento bidireccional (`\u2066`, `\u2069`, `\u200B-\u200F`, `\u202A-\u202E`, `\uFEFF`), lo que impedía que `.trim()` eliminase el espacio previo a `#` cuando quedaba encerrado entre `\u2069` y `\u2066`.
* **La Solución:**
  1. Se eliminó `.split(/\s+/)[0]` en `parseMultiSearchInput` (`frontend/src/App.jsx`) para conservar espacios internos válidos en los tags de Riot.
  2. Se añadió limpieza de caracteres invisibles bidi (`replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '').trim()`) tanto en `handleSearch` y `performSearch` (`frontend/src/App.jsx`) como en `cleanRiotIdPart` dentro de `backend/server.js`, y se desplegó en producción.

## 10. Disco VPS al 91% y tormentas de HTTP 429/504 en `league-v4`
* **El Problema:** En la revisión del 4 de Diciembre de 2026 se detectaron dos incidencias activas en producción:
  1. El disco del VPS (`/dev/vda1`, 8.7 GB) alcanzaba el **91% de uso** (solo 800 MB libres): `database.sqlite` pesaba 1.4 GB (25.000 partidas en `matches` y 31.419 registros en `player_ranks`), `/var/log/journal` consumía 343 MB sin tope y `/var/log/soloq-sync.log` acumulaba 16 MB sin rotación.
  2. `rift-tracker-backend` registraba 355 errores HTTP `429` en `league/v4/entries/by-puuid` (compartiendo la Riot API Key con el cron `soloq-sync` cada 15 min) junto con un `504` (`retry-after: 120`) puntual de Riot en `euw1`. Al fallar sin cortocircuito ni respaldo previo, las respuestas devolvían rangos vacíos o `UNRANKED`.
* **La Solución:**
  1. **Saneamiento de logs y límites del sistema en VPS:** Se ejecutó `journalctl --vacuum-size=50M` (liberando 302 MB) con límite permanente `SystemMaxUse=50M` en `/etc/systemd/journald.conf.d/size.conf`, se añadió rotación en `/etc/logrotate.d/soloq-sync` (recortando el log actual a las últimas 200 líneas) y se limpiaron los logs acumulados con `pm2 flush`.
  2. **Poda y compactación segura de SQLite (`VACUUM INTO`):** Se redujo `matches` de 25.000 a 10.000 filas, se purgaron 29.475 entradas de `player_ranks` con más de 30 días y se compactó con `PRAGMA auto_vacuum = INCREMENTAL` + `VACUUM INTO` (evitando el `SQLITE_FULL` de un `VACUUM` in-place). `database.sqlite` bajó de **1.4 GB a 618 MB** (`PRAGMA integrity_check` = `ok`, `auto_vacuum` = `2`), dejando **1.9 GB libres (80% usado)** en `/dev/vda1`.
  3. **Circuit breaker de `league-v4` y fallback de rango (`backend/server.js`):** Se añadió un circuit breaker (`leagueCircuitOpenUntil`) que abre entre 10s y 120s respetando `Retry-After` ante `429`/`503`/`504`, conservando los rangos previos de `summoners`/`player_ranks` (con TTL reducido a 5 min si el perfil quedó degradado) y bajando el auto-prune periódico a 10.000 partidas + `PRAGMA incremental_vacuum(200)`. Verificado con `backend/test-circuit-breaker.js`.

## 11. Saturación de disco (100%) por scraper distribuido (106k req/día) y fuga en tablas sin límite
* **El Problema:** El 11 de Diciembre de 2026 el tracker volvió a fallar con `Connection / Search Error` porque el disco del VPS (`/dev/vda1`, 8.7 GB) alcanzó el **100% (0 libres)** (`SQLITE_FULL`). Un rastreo distribuido desde decenas de IPs rotativas (`104.252.x.x`, `74.0.x.x`, etc.) con huella de navegador automatizado (ver tracker-ratelimit.conf) (106.036 peticiones en `access.log.1`, 35 MB/día; estimación previa, los logs originales ya no existen) más `GoogleOther` y otros bots no filtrados coincidió con un crecimiento masivo sobre URLs del sitemap. Aunque `matches` se mantuvo en `10.146` filas, las tablas sin tope crecieron: `player_season_matches` de `383k` a **`4.303.480` filas**, `summoner_directory` a **`491.473`**, `player_season_champions` a **`10.638`** y `summoners` a **`23.001`**, inflando `database.sqlite` a **2.4 GB**.
* **Causa Técnica Adicional:** En `node-sqlite3`, `db.run('PRAGMA incremental_vacuum(N)')` solo ejecuta un paso (1 página), mientras que `db.all('PRAGMA incremental_vacuum(N)')` libera las `N` páginas al sistema operativo.
* **La Solución:**
  1. **Recuperación segura en disco:** Limpieza de `access.log.1` (35 MB), `pm2 flush`, `journalctl --vacuum-size=20M`, poda por lotes de `rowid` en todas las tablas y recuperación de **486.849 páginas** (~1.9 GB) con `db.all('PRAGMA incremental_vacuum(2000)')`. `database.sqlite` pasó de **2.4 GB a 479 MB** (`integrity_check: ok`), dejando **2.0 GB libres (78% usado)** en `/dev/vda1`.
  2. **Auto-purga unificada en `backend/server.js` (`pruneDatabaseCache`):** Topes permanentes por `rowid` con lock y cooldown de 5 min (+ timer cada 15 min) en todas las tablas (`matches`: 8.000, `player_season_matches`: 150.000, `summoner_directory`: 50.000, `summoners`: 5.000, `player_ranks`: 25.000 y <30 días, `player_season_champions`: 1.500) + `db.all('PRAGMA incremental_vacuum(2000)')`.
  3. **Filtro ampliado de bots, límite de sitemap y Nginx `limit_req`:** Añadidos `GoogleOther`, `Google-InspectionTool`, `ExaSearchBot`, `GPTBot`, `ClaudeBot`, `HeadlessChrome`, etc. en `BOT_UA_REGEX` y `/etc/nginx/conf.d/tracker-ratelimit.conf` (`map $http_user_agent $is_tracker_bot`), rate limit en `/api/` (`10r/s` por IP, `12r/s` global, HTTP `429`), y tope de **2.500 perfiles** en `/api/sitemap.xml` en producción.

## 12. Blindaje de cuota Riot, corte en desconexiones (499), purga protegida y alertas en VPS
* **El Problema:** Tras la rotación de IPs asociada a la huella de navegador automatizado (ver tracker-ratelimit.conf), peticiones concurrentes seguían disparando múltiples 429 simultáneos contra `League-V4`, los clientes que abortaban (`499`) dejaban bucles de descarga en curso y la purga automática no excluía explícitamente a los participantes de `soloq-challenge`.
* **La Solución:**
  1. **Limitadores globales y comprobación estricta de breaker (`leagueLimiter` / `matchLimiter`):** En `backend/server.js`, `createConcurrencyLimiter(1)` serializa las llamadas a `league-v4` (comprobando `isLeagueCircuitOpen()` antes de dormir y justo antes de `httpGet`), y `createConcurrencyLimiter(8)` acota las descargas concurrentes de `match-v5`.
  2. **Corte de bucles en desconexiones `499` (`trackClientDisconnect`):** Detecta `req.on('aborted')` y `res.on('close')` (cuando `!res.writableEnded`) y detiene la iteración antes de iniciar nuevas descargas/pasos en `/api/summoner`, `/api/matches`, `/api/season-stats`, `/api/season-champions`, `resolvePlayerRanks` y `fetchMatchesConcurrently` (sin abortar llamadas ya en vuelo).
  3. **Purga con PUUIDs protegidos (`protected-puuids.json` + SoloQ Challenge):** `getProtectedPuuids()` combina `backend/protected-puuids.json` con los `puuid` devueltos por `getChallengePlayers({ strict: true })` (solo lectura sobre `dev.db`) para preservar sus filas y partidas en las 6 tablas durante `pruneDatabaseCache`. Falla cerrado ante errores de lectura/conexión y escala a `console.error` tras 4 abortos consecutivos; incluye `node backend/server.js --dry-run` y tope de cola en `leagueLimiter(1)` (`maxQueue=50`, `queueTimeoutMs=2000`). Verificado en `backend/test-circuit-breaker.js`.
  4. **Regla Nginx + Scripts de alerta Discord:** Rate limit específico por UA de scraper (`10r/m`, `burst=5`) en `/etc/nginx/conf.d/tracker-ratelimit.conf` (y borrador en `deploy/tracker-ratelimit.conf` limitando `tracker_api_global` solo a bots), `deploy/deploy.sh` y scripts en `/usr/local/bin/tracker-alert-{disk,db,scraper}.sh` con cooldown de 1h (leyendo `/etc/tracker-alerts.env`).

## 13. Operación, Protección y Recuperación (Guía de Referencia)

Resumen operativo autocontenido para mantenimiento y diagnóstico futuro sin depender de contexto previo:

### 1. Qué pasó históricamente (Octubre y Diciembre de 2026)
- **Dos incidentes de disco lleno (`SQLITE_FULL` en `/dev/vda1`, 8,7 GB):**
  1. En octubre de 2026, `database.sqlite` alcanzó 2,4 GB (ver sección 4); el registro de aquella fecha lo atribuyó a rastreo sobre el sitemap, pero los logs originales de Nginx ya rotaron y no permiten reverificar la causa exacta.
  2. El 11 de diciembre de 2026 el disco llegó al 100 % (`SQLITE_FULL`) y el circuit breaker se abrió por 429 en `League-V4`; coincidió con un pico de tráfico con huella de navegador automatizado (ver tracker-ratelimit.conf) (estimación previa de ~106k peticiones en `access.log.1`, los logs originales ya no existen; la causa del crecimiento no está demostrada). En las tablas entonces sin tope se registraron `4.303.480` filas en `player_season_matches` y `491.473` en `summoner_directory` (medición de la sección 11 tomada durante la recuperación del 11 de diciembre).

### 2. Capas de protección activas y dónde vive cada una
- **Poda acotada y lista protegida (`backend/server.js` → `pruneDatabaseCache`):**
  - Topes permanentes por `rowid`: `matches` (8.000), `player_season_matches` (150.000), `summoner_directory` (50.000), `summoners` (5.000), `player_ranks` (25.000 y <30 días), `player_season_champions` (1.500), más `db.all('PRAGMA incremental_vacuum(2000)')` (en `node-sqlite3`, `db.run` solo libera 1 página; debe usarse `db.all`).
  - **Fail-closed:** `getProtectedPuuids()` combina los PUUIDs de `PROTECTED_PUUIDS_PATH` (o `backend/protected-puuids.json` si la variable no está definida) con `Player` de `soloq-challenge` (`dev.db` en modo `OPEN_READONLY`). Si falla cualquiera de las dos fuentes, la purga aborta sin borrar nada y tras 4 abortos seguidos registra `console.error`.
  - **Por qué el fichero real vive fuera de Git:** el repositorio remoto es público; la lista real de PUUIDs protegidos va fuera del repo (ej. `/etc/tracker/protected-puuids.json` con permisos `600`, referenciada en `backend/.env` mediante `PROTECTED_PUUIDS_PATH`), evitando además ensuciar el árbol Git del VPS.
  - **Simulación sin borrar:** `node backend/server.js --dry-run` (con el servicio parado o en solo lectura) muestra `deletable` y `protectedBelowCutoff` por tabla.
- **Límites de cuota Riot (`backend/server.js`):**
  - `leagueLimiter = createConcurrencyLimiter(1, { maxQueue: 50, queueTimeoutMs: 2000 })`: serializa `League-V4` a 1 petición simultánea, rechaza por encima de 50 en cola (`LIMITER_QUEUE_FULL`) o tras 2 s (`LIMITER_QUEUE_TIMEOUT`) y devuelve rangos cacheados/vacíos sin abrir falsamente el breaker.
  - Circuit breaker (`leagueCircuitOpenUntil`) en `resolvePlayerRanks` y `/api/summoner`: ante HTTP `429`/`503`/`504`, bloquea nuevas llamadas a `League-V4` entre 10 s y 120 s según `Retry-After`.
  - `matchLimiter = createConcurrencyLimiter(8)`: acota las descargas simultáneas de `Match-V5`.
- **Corte ante desconexiones de cliente `499` (`trackClientDisconnect`):** marca peticiones abortadas (`req.on('aborted')` / `res.on('close')` antes de terminar) y detiene los bucles de descarga antes de lanzar nuevas iteraciones (sin cancelar llamadas Axios ya en vuelo).
- **SQLite WAL y concurrencia (`backend/db.js`):** en `db.serialize` se fijan `busy_timeout = 5000`, `journal_mode = WAL`, `synchronous = NORMAL` y `journal_size_limit = 67108864` (64 MB) para eliminar errores `SQLITE_BUSY` y evitar crecimiento ilimitado de `-wal`.
- **Nginx (`/etc/nginx/conf.d/tracker-ratelimit.conf` y `deploy/tracker-ratelimit.conf`):**
  - `tracker_api_ip`: `10r/s` por IP (`burst=30 nodelay`).
  - `tracker_api_global`: `12r/s` (`burst=40 nodelay`) aplicado **solo** a bots conocidos (`$is_tracker_bot = 1`; clave vacía para usuarios normales).
  - `tracker_scraper`: `10r/m` (`burst=5 nodelay`, HTTP `429`) para la huella de navegador automatizado (ver tracker-ratelimit.conf). **Limitación importante:** depende por completo del `User-Agent`; si el extractor cambia de cabecera, el freno recae en `tracker_api_ip` y en las protecciones del backend.

### 3. Sistema de alertas (cron, umbrales, rotación y pruebas)
- **Scripts en el VPS (`/usr/local/bin/`, permisos `750`):**
  - `tracker-alert-disk.sh` (cron `*/15 * * * *`): avisa si `/` alcanza `>= 85 %`.
  - `tracker-alert-db.sh` (cron `*/15 * * * *`, copia versionada en `deploy/tracker-alert-db.sh`): suma `database.sqlite` + `-wal` + `-shm` y avisa si supera `700 MB`.
  - `tracker-alert-scraper.sh` (cron `5 * * * *`): cuenta peticiones de la huella de navegador automatizado (ver tracker-ratelimit.conf) en la hora anterior leyendo `access.log` y `access.log.1` y avisa si supera `>= 3000`.
- **Log y rotación:** escriben errores a `/var/log/tracker-alerts.log` (`chmod 640`), rotado semanalmente por `/etc/logrotate.d/tracker-alerts` (4 rotaciones, comprimido, `copytruncate`).
- **Cooldown:** máximo 1 aviso por hora (`3600 s`) por cada alerta mediante marcas `/tmp/tracker-alert-{disk,db,scraper}.last`.
- **Fichero de configuración de avisos (`/etc/tracker-alerts.env`):** permisos `600`, solo `root`, **nunca en el repo ni en `crontab`**. Contiene una única asignación `CLAVE="https://..."` cuyo nombre exacto figura dentro de los tres scripts `/usr/local/bin/tracker-alert-*.sh`. Si falta o está vacío, los scripts fallan en stderr con código `1`.
- **Cómo probar una alerta sin romper producción:**
  1. Crear copia temporal bajando el umbral (ejemplo disco: `sed 's/-ge 85/-ge 1/' /usr/local/bin/tracker-alert-disk.sh > /tmp/test-alert-disk.sh`).
  2. Ejecutar una vez `bash /tmp/test-alert-disk.sh` y confirmar recepción en Discord.
  3. **Obligatorio al terminar:** borrar tanto `/tmp/test-alert-disk.sh` como `/tmp/tracker-alert-disk.last` para no silenciar alertas reales durante 1 hora.

### 4. Despliegue y backup online de SQLite
- **Despliegue estándar:** `bash /root/rift-tracker/deploy/deploy.sh`. Incluye guarda *fail-closed* que aborta si `git status --porcelain` no está vacío, ejecuta `git pull --ff-only`, corre `npm ci --omit=dev` solo si cambió `backend/package-lock.json`, valida `node -c backend/server.js` y reinicia `pm2 restart rift-tracker-backend --update-env`.
- **Backup seguro con WAL activo:** **nunca** usar `cp` en caliente sobre `database.sqlite` mientras WAL esté activo (dejaría fuera transacciones en `-wal` o produciría copias inconsistentes). El CLI `sqlite3` no está instalado en el VPS, así que se usa la Online Backup API de Python:
  ```bash
  python3 -c "import sqlite3; s=sqlite3.connect('/root/rift-tracker/backend/database.sqlite', timeout=10); d=sqlite3.connect('/root/database.backup.sqlite'); s.backup(d); d.close(); s.close()"
  python3 -c "import sqlite3; c=sqlite3.connect('/root/database.backup.sqlite'); print(c.execute('PRAGMA integrity_check').fetchall()); c.close()"
  ```

### 5. Vuelta atrás (Rollbacks)
- **Volver SQLite de `WAL` a `DELETE`:**
  1. `pm2 stop rift-tracker-backend`
  2. Consolidar WAL y cambiar modo:
     ```bash
     python3 -c "import sqlite3; c=sqlite3.connect('/root/rift-tracker/backend/database.sqlite'); print(c.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchall()); print(c.execute('PRAGMA journal_mode=DELETE').fetchall()); c.close()"
     ```
  3. Verificar con `ls -lh /root/rift-tracker/backend/database.sqlite*` que no quedan `-wal` ni `-shm`.
  4. Revertir `backend/db.js` en Git, hacer deploy/pull y arrancar `pm2 start rift-tracker-backend --update-env`.
- **Revertir un despliegue de código:** parar `pm2 stop rift-tracker-backend`, restaurar desde el `.tgz` de `/root/rift-tracker-backup-*.tgz` (o hacer `git checkout <commit>` limpio si no requiere dependencias anteriores) y arrancar `pm2 start rift-tracker-backend --update-env`.

### 6. Estado conocido y trampas actuales
- **Frontend en producción (`/var/www/tracker/`):** los estáticos servidos actualmente se compilaron desde la rama `frontend-season-stats` (ya mergeada en `main` junto con la corrección de lint de `primaryRank`). **No recompilar `frontend/dist`** sin verificar antes el comportamiento en una compilación de prueba y revisar el baseline de ESLint pendiente.
- **Rama `seo-allowlist` en pausa:** queda aislada con su lógica de SSR solo para bots autorizados. Para retomarla hará falta validar qué rutas entran en una allowlist reducida, añadir `noindex` al resto de perfiles fuera de ella y revisar la estrategia del sitemap estático.

### 7. Chequeo rápido de salud (`tracker-health.sh`)
- Ejecutar `/usr/local/bin/tracker-health.sh` (versión en repo: `deploy/tracker-health.sh`). Es estrictamente **de solo lectura** (usa conexión `mode=ro`, no lee `/etc/tracker-alerts.env` y no modifica ficheros ni procesos).
- **Qué vigilar a las 24–48 h tras cualquier cambio:**
  1. Sección **1 (Base de datos):** `journal_mode=wal`, `-wal` por debajo de `64 MB` y suma total muy por debajo de `700 MB`.
  2. Sección **2 (Disco):** `/` por debajo del `80 %` y `/var/log` estable.
  3. Sección **3 y 4 (PM2 y Logs):** todos los procesos `online`, `SQLITE_BUSY=0`, `Insert failed=0` y sin nuevos `Aborted (fail-closed)` (si el log histórico contiene alguno previo ya revisado, vigilar que no suba el contador).
  4. Sección **6 (Alertas):** `/var/log/tracker-alerts.log` en `0 bytes` (o solo salidas esperadas) y `3` líneas activas en `crontab`.

## 14. Estado tras el despliegue
- **Commit desplegado en producción (`main`):** `fc5d336`
- **Fecha de verificación:** 12 de diciembre de 2026 (`16:36 UTC`)
- **Resultado de la verificación:**
  - `deploy/deploy.sh` aplicó el fast-forward limpio en `/root/rift-tracker` con backup previo en `/root/` y `git status -s` vacío.
  - SQLite en modo `WAL` (`database.sqlite` 459M, `-wal` 387K, `-shm` 32K) y disco al 79 % (`1,9 GB` libres).
  - Todos los procesos de PM2 `online` (`rift-tracker-backend` reiniciado con `0` `SQLITE_BUSY` y `0` `Insert failed`).
  - Rutas en vivo respondiendo HTTP `200` (raíz, tabla de clasificación del challenge y búsqueda de invocador de prueba).
  - Límite de Nginx para huella automatizada verificado con ráfaga de 10 peticiones (`6` respuestas `200` + `4` respuestas `429`) y petición con navegador normal en `200`.
- **Nota sobre avisos de `tracker-health.sh`:** los veredictos de la sección de logs (`SQLITE_BUSY`, `Insert failed`, `Aborted (fail-closed)` y aperturas del circuit breaker) ahora son **relativos a la ejecución anterior**, comparando contra `/var/tmp/tracker-health.last` (`chmod 600`) y marcando `AVISO` únicamente cuando alguno de esos contadores sube respecto al chequeo previo.

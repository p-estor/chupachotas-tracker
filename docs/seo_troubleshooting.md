# Registro de Problemas y Soluciones SEO (Chupachotas Tracker)

Este documento registra los problemas técnicos de posicionamiento (SEO) y rendimiento encontrados en el proyecto, así como la solución exacta que se implementó para cada uno.

## 1. Error de Google Search Console: "Crawled - currently not indexed" (Cloaking accidental)
* **El Problema:** Nginx tenía configurado un endpoint \/api/bot-seo\ para devolver un HTML muy básico a los bots de redes sociales (Twitter, Discord) para generar tarjetas con imágenes bonitas. Sin embargo, la regla de Nginx también atrapaba a \googlebot\. Como resultado, Google recibía una página casi vacía en lugar de la aplicación completa de React, por lo que decidía no indexarla por falta de contenido.
* **La Solución:** Se modificó el archivo de configuración de Nginx (\/etc/nginx/sites-available/tracker\) para eliminar a los motores de búsqueda (Googlebot, Bingbot, etc.) de la regla de redirección. Ahora los motores de búsqueda reciben la app en React completa y ejecutan el JS para ver los perfiles reales.

## 2. Error de GSC: "Duplicate without user-selected canonical" (Etiquetas estáticas en SPA)
* **El Problema:** Al ser una Single Page Application (React/Vite), el archivo \index.html\ base siempre tenía el mismo \<title>\ ("Chupachotas Tracker") y la misma descripción. Cuando Googlebot leía distintos perfiles de invocadores, veía que los metadatos eran idénticos y creía que eran páginas duplicadas, negándose a indexarlas de forma independiente.
* **La Solución:** Se inyectó código en \rontend/src/App.jsx\ dentro del \useEffect\ de carga del invocador. Ahora, React modifica dinámicamente el \document.title\, la etiqueta \<meta name="description">\ y añade un \<link rel="canonical">\ único para cada invocador una vez que los datos de la API se cargan. Googlebot, al ejecutar el JS, detecta URLs únicas y ricas.

## 3. Falta de descubrimiento de URLs (Páginas huérfanas)
* **El Problema:** La página principal solo tenía una barra de búsqueda y ningún enlace HTML que un robot pudiera seguir para descubrir los perfiles de los jugadores cacheados.
* **La Solución:** Se creó un endpoint \/api/sitemap.xml\ en \ackend/server.js\ que lee dinámicamente de la base de datos (tabla \summoner_directory\) y genera un mapa en formato XML. Se envió este archivo a Google Search Console.

## 4. Posicionamiento en múltiples idiomas sin enrutamiento de URL
* **El Problema:** El proyecto tiene i18n, pero no cambia la URL según el idioma (ej. no existe \/en/\ ni \/es/\). Esto provoca que Google solo indexe los términos del idioma por defecto, perdiendo búsquedas valiosas en inglés como "LoL Stats" o "Match History".
* **La Solución:** Se aplicó una estrategia de SEO Bilingüe ("Spanglish") en los metadatos dinámicos. El título inyectado por React pasó a ser \[Nombre] - LoL Stats, MMR & Estadísticas...\. De este modo, al estar las palabras clave de ambos idiomas en el VIP del SEO (el Title y el Meta Description), Google indexa el sitio para búsquedas internacionales.

## 5. Rendimiento Lighthouse: "Use efficient cache lifetimes" y "Render-blocking"
* **El Problema:** Lighthouse marcaba una nota de 58 en Performance. Faltaban encabezados de caché para nuestros propios estáticos, y las fuentes de Google se cargaban dentro del CSS mediante \@import\, bloqueando el renderizado.
* **La Solución:** 
  1. Se añadieron cabeceras en Nginx para los archivos de la carpeta \/assets/\: \Cache-Control "public, max-age=31536000, immutable"\.
  2. Se movió la carga de Google Fonts al \index.html\ utilizando \<link rel="preconnect">\, lo que permite descargarlas en paralelo y elimina el cuello de botella del CSS. (Nota: Lighthouse aún avisa de "cache lifetimes" residuales, pero pertenecen al CDN externo de Riot Games, el cual no podemos controlar).

## 6. Error de GSC (Actualización): Validation Failed en "Duplicate sin canonical"
* **El Problema:** La inyección de metadatos mediante React (desde el cliente) era demasiado lenta. Googlebot tomaba una "foto" del HTML antes de que la llamada a la API de Riot terminase, por lo que seguía viendo el título genérico.
* **La Solución:** Se implementó *Server-Side Injection (SSI)*. Nginx ahora intercepta a Googlebot y lo envía a \/api/bot-seo\. El backend lee el \index.html\ real de React, inyecta las etiquetas SEO dinámicas directamente en el código fuente, y devuelve la app completa. Googlebot recibe los metadatos perfectos de forma instantánea.

## 7. Error de GSC: "Duplicate without user-selected canonical" en perfiles inexistentes o eliminados (Soft 404)
* **El Problema:** Googlebot rastreó URLs de invocadores antiguos que cambiaron de nombre o ya no existen en Riot (ej. `hygonskitten-kandi?match=...` o `Challengerina-EGO`). En `/api/bot-seo`, cuando la llamada a la API de Riot fallaba con 404, el bloque `catch` devolvía `index.html` con código HTTP `200 OK`, el `<title>` genérico de la home y sin etiqueta canonical. Googlebot interpretaba esto como un "Soft 404" (duplicado de la página de inicio sin canonical).
* **La Solución:** En el bloque `catch` de `/api/bot-seo` en `backend/server.js`, ahora se inyecta `<meta name="robots" content="noindex, nofollow" />`, se modifica el título a "Invocador no encontrado - Chupachotas Tracker" y se devuelve un código de estado HTTP `404 Not Found`. De este modo, Googlebot descarta inmediatamente estas URLs muertas del índice sin considerarlas duplicados.

## 8. Pérdida de verificación de propiedad en Google Search Console (Codificación UTF-16 LE)
* **El Problema:** Google Search Console volvió a pedir verificar la propiedad de `tracker.chupachotas.es`. El archivo `frontend/public/google65d567d956bcc53c.html` se había guardado en Windows con codificación UTF-16 LE (con BOM y bytes nulos entre cada carácter: `112 bytes` en lugar de `53 bytes`). Al desplegar `frontend/dist/*`, machacó el archivo del servidor y el validador de Google no podía leer el texto plano.
* **La Solución:** Se reescribió `frontend/public/google65d567d956bcc53c.html` y `/var/www/tracker/google65d567d956bcc53c.html` en ASCII/UTF-8 puro sin BOM (`53 bytes` exactos: `google-site-verification: google65d567d956bcc53c.html`).

## 9. Arquitectura OP.GG: SSR en `/api/bot-seo`, Cero consumo de API Riot para Bots y Sitemap Paginado Ilimitado
* **El Problema:** Al rastrear miles de URLs del sitemap, Googlebot agotaba las 100 peticiones/2min de la API de Riot (`429 Rate Limit`), provocando **416 Soft 404** (cuando React pintaba el mensaje de error con HTTP 200) y **2.454 páginas en "Crawled - currently not indexed"** (porque `/api/bot-seo` enviaba `<div id="root"></div>` vacío).
* **La Solución:**
  1. **Resolución 100% local en SQLite para Bots (`getLocalSummonerFallback`):** Cuando el `User-Agent` es un bot (`Googlebot`, `Bingbot`, etc.), tanto `/api/bot-seo` como `/api/summoner` sirven los datos desde `summoners` (ignorando el TTL) o desde `summoner_directory` + `player_ranks` (enriquecido con el último campeón, KDA y resultado de partida en `db.js`). Cero llamadas a Riot en rastreos masivos.
  2. **Pre-renderizado SSR dentro de `<div id="root">`:** `/api/bot-seo` inyecta un bloque `<main>` con `<h1>`, descripción, rango SoloQ/Flex, nivel y última partida jugada directamente en el HTML antes de enviarlo a Googlebot.
  3. **Gestión de errores HTTP semánticos:** Si Riot devuelve `429` o `5xx`, nunca se devuelve `404` ni `Soft 404`, sino `503 Service Unavailable` con cabecera `Retry-After: 120` (o el fallback local). Si un invocador devuelve `404` real en Riot, se elimina automáticamente de `summoner_directory` para limpiar el Sitemap.
  4. **Sitemap Paginado Escalable (`/api/sitemap.xml`):** Ampliado a bloques de 40.000 URLs por página con generación automática de `<sitemapindex>` cuando supera las 40.000 entradas (soportando hasta 500.000 invocadores en directorio).

## 10. Fallo de Validación Masivo en GSC (Nov 2026): El WRS de Chromium, Soft 404 por Hidratación React, Thin Content y robots.txt UTF-16
* **El Problema:** El 7 de Noviembre de 2026, Google Search Console reportó un fallo masivo en las validaciones de indexación:
  - **Soft 404:** 2.538 fallidas / 3.028 páginas.
  - **Crawled - currently not indexed:** 2.851 fallidas / 4.310 páginas.
  - **Not found (404):** 74 fallidas / 268 páginas.
  - **Duplicate without user-selected canonical:** 1 fallida / 54 páginas.

* **Causas Raíz Descubiertas en Auditoría Forense:**
  1. **Googlebot ejecuta Chromium y destruía el SSR:** Googlebot WRS (Web Rendering Service) ejecuta un navegador Chromium completo (`Chrome/153 Mobile`). Cuando Googlebot solicitaba `/euw/:player`, Nginx lo pasaba a `/api/bot-seo`. El endpoint inyectaba el resumen SSR en `<div id="root">`, pero **dejaba intacta la etiqueta `<script type="module" src="/assets/index-....js"></script>`**. Chromium descargaba y ejecutaba la SPA de React (`ReactDOM.createRoot`), lo que borraba de un plumazo todo el contenido SSR inyectado. Luego React llamaba a `/api/matches/:region/:puuid`, donde una regla `if (isBot) return res.json([])` devolvía un array vacío. React pintaba la caja de error: *"No se encontraron partidas para este invocador"* con HTTP 200 OK. Googlebot detectaba un perfil vacío con mensaje de error y lo clasificaba automáticamente como **Soft 404**.
  2. **Thin Content en Sitemap (44.400 URLs masivas):** `/api/sitemap.xml` volcaba sin filtro toda la tabla `summoner_directory`. Alrededor de ~10.000 filas correspondían a participantes "fantasma" (jugadores casuales indexados de partidas de otros) que no tenían rango, ni partidas en la base de datos, ni perfil en `summoners`. Googlebot los rastreaba, veía páginas sin historial ni valor único y los descartaba como contenido pobre (**"Crawled - currently not indexed"**), agotando además el presupuesto de rastreo (*crawl budget*).
  3. **URLs Duplicadas por espacios en blanco:** 322 filas en `summoner_directory` contenían espacios al inicio o al final (ej. `' boute en train'`). El sitemap generaba URLs como `/euw/%20boute%20en%20train-EUW` que entraban en conflicto con `/euw/boute%20en%20train-EUW`, causando el fallo de **"Duplicate without user-selected canonical"**.
  4. **`robots.txt` corrupto en UTF-16 LE y sin Sitemap:** El archivo `/var/www/tracker/robots.txt` en el VPS tenía codificación binaria UTF-16 Little Endian con BOM (`\xff\xfe U\x00s\x00e\x00r...`), lo que rompía los parsers de los rastreadores y no incluía la directiva `Sitemap:`.

* **La Solución Estructural Implementada:**
  1. **Eliminación Total de Scripts de Cliente para Bots en `/api/bot-seo`:** Se eliminaron mediante expresiones regulares todas las etiquetas `<script type="module">` y `<link rel="modulepreload">` del HTML servido a bots. Chromium recibe HTML puro con CSS y datos estructurados JSON-LD (`schema.org/ProfilePage`), garantizando que React nunca se ejecute en Googlebot ni borre el contenido SSR.
  2. **Renderizado SSR Enriquecido con Tabla de Partidas Reales:** Se integró la consulta a `player_season_matches` dentro de `/api/bot-seo`. Si el jugador tiene partidas en la base de datos, se genera una tabla HTML semántica (`<table>`) con Modo de juego, Campeón, Rol, Victoria/Derrota, KDA exacto, CS y duración en minutos.
  3. **Caché Local para Bots en `/api/matches`:** Si algún bot consulta la API de partidas, se devuelven las partidas existentes en SQLite (`player_season_matches` / `matches`) sin llamar a Riot API, evitando respuestas vacías `[]`.
  4. **Filtro de Calidad en Sitemap (`/api/sitemap.xml`):** Se restringió el sitemap para incluir **únicamente perfiles de alto valor** (`last_champ IS NOT NULL` o presentes en `summoners` o con rango en `player_ranks`), agrupados por `LOWER(TRIM(game_name)), LOWER(TRIM(tag_line))` y con `<lastmod>` dinámico. Esto redujo el sitemap de 44.403 a 34.718 URLs legítimas y eliminó el Thin Content.
  5. **Saneamiento de Base de Datos y Prevención:** Se ejecutó `UPDATE summoner_directory SET game_name = TRIM(game_name), tag_line = TRIM(tag_line)` limpiando los 322 registros afectados, y se añadió `.trim()` en `indexParticipants` para blindar inserciones futuras.
  6. **Reescritura de `robots.txt` en ASCII/UTF-8:** Se desplegó el archivo en `/var/www/tracker/robots.txt` en texto ASCII plano con la directiva `Sitemap: https://tracker.chupachotas.es/api/sitemap.xml`.
  7. **Páginas 404 Semánticas sin React:** Si un invocador no existe, `/api/bot-seo` devuelve HTTP 404 real, sin scripts de React, con `<meta name="robots" content="noindex, follow" />` y un mensaje claro para bots.

## 11. Resolución de "Crawled - currently not indexed" (Filtro Estricto de Calidad) y Clarificación de "Not found (404)"
* **El Problema:** Tras solventar el Soft 404 mediante el filtrado de scripts de React, Search Console reportó que "Crawled - currently not indexed" y "Not found (404)" seguían fallando.
* **Causas Raíz Detectadas:**
  1. **El sitemap seguía incluyendo 41.000 participantes 'fantasma' (54.285 URLs en total):** La comprobación `last_champ IS NOT NULL` incluía a todos los jugadores de partidas compartidas. Googlebot rastreaba cuentas de nivel 18, unranked y con 1 única partida registrada (ej. `Gay4Pay#EUW`), y su sistema *Helpful Content* las rechazaba como **Thin Content / Contenido de bajo valor**, rehusando indexarlas ("Crawled - currently not indexed").
  2. **El funcionamiento de la validación de 404 en Search Console:** Las URLs que daban 404 (`Papatiz#165`, `no ego#EUW21`, etc.) son de jugadores que cambiaron de nombre o ya no existen en Riot Games (la propia API de Riot devuelve 404). En GSC, pulsar "Iniciar validación" en un informe de 404 comprueba si las páginas *vuelven a estar disponibles* (devuelven 200). Al seguir dando 404, GSC marca la validación como "Failed". Según la documentación oficial de Google (John Mueller), **las páginas inexistentes DEBEN dar 404/410 y nunca deben validarse en Search Console**, ya que Google las desindexa de forma natural y no penalizan el dominio.
* **Soluciones Implementadas:**
  1. **Sitemap Estricto de Alta Calidad (reducido de 54.285 a 17.468 URLs):** Se eliminó `last_champ IS NOT NULL` como criterio suficiente. Ahora `/api/sitemap.xml` exige que el invocador haya sido buscado por un usuario (`puuid IN summoners`), posea rango SoloQ clasificado (`player_ranks`) o cuente con al menos 3 partidas en `player_season_matches`. El sitemap pasa a ser un `<urlset>` único y rápido de 17.468 perfiles de alta relevancia.
  2. **Etiqueta Dinámica `<meta name="robots" content="noindex, follow" />` para Cuentas Fantasma:** Si Googlebot visita una URL antigua de un participante casual sin rango ni historial, el servidor le sirve un encabezado con `noindex`. Googlebot traslada estas URLs de "Crawled - currently not indexed" a "Excluidas por etiqueta noindex", lo que elimina la penalización de calidad sobre el dominio.
  3. **Código HTTP 410 Gone en Perfiles Inexistentes:** Los perfiles no encontrados en Riot devuelven `HTTP 410 Gone` (eliminación permanente) con `noindex`, ordenando a Googlebot cesar reintentos periódicos y purgar la URL de inmediato.

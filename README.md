# WT Tactical

**WT Tactical** — локальная программа для тактического разбора реплеев **War Thunder** в 2D и 3D. Интерфейс работает в браузере поверх локального HTTP-сервера Go.

Программа решает две задачи:
- воспроизводит ход одного боя на 2D-карте или в 3D-сцене;
- накладывает несколько боёв на одну карту в мировых координатах Dagor.

---

## Возможности

### 1. Разбор боя (2D и 3D)

**2D-режим (Canvas2D, 60 FPS):**
- **Производительная отрисовка:** перемещение карты, масштабирование и воспроизведение работают в отдельном цикле `requestAnimationFrame` вне состояния React.
- **Масштабы карты:** переключение между танковым (`Tank`) и авиационным (`Air`) масштабами.
- **Траектории боеприпасов:** построение траекторий с учётом высоты и наведения для ЗУР/ПТУР, авиабомб/УАБ и ракет.
- **Иконки техники:** отдельные геометрические иконки для истребителей, штурмовиков, бомбардировщиков, вертолётов, наземной техники (ЛТ, СТ, ТТ, САУ, ЗСУ) и флота.
- **Объекты миссии и телеметрия:**
  - контрольные точки с текущим владельцем и прогрессом захвата;
  - барьеры боевой зоны (`battle_areas`) и запретные зоны (`exclude_areas`);
  - точки возрождения, аэродромы и вертолётные площадки;
  - секторы взгляда и прицеливания, линии выстрелов и остовы уничтоженной техники;
  - фильтры по союзникам, противникам, типам техники, конкретным игрокам и взводу;
  - инструмент «Линейка» для измерения расстояний на карте;
  - лента событий с быстрым переходом к моменту времени.

**3D-режим (Three.js):**
- **3D-рельеф карты:** загрузка детальных высот HM2 из файлов игры через `wt-scene-exporter`, предзагруженных карт высот через `scripts/sync_heightmaps.py` или восстановление рельефа по телеметрии боя.
- **Проекция зон на рельеф:** барьеры боевой зоны (`battle_areas`, `exclude_areas`) и контуры объектов повторяют профиль местности (`terrain-draped`).
- **5 режимов камеры:**
  - `Орбита` — тактическая орбитальная камера с пресетами ракурса;
  - `Свободная` — свободный полёт по карте (`WASD` + `E`/`Q` + `Shift`/`Alt` + мышь);
  - `3-е лицо` — камера слежения за выбранной техникой;
  - `1-е лицо` — вид от командира или кабины с учётом наклонов корпуса;
  - `Игрок` — вид глазами игрока в бою (направление взгляда, прицел, бинокль, зум).
- **3 уровня качества:** `Низк.`, `Сред.` и `Выс.` (управление детализацией сетки рельефа, тенями, освещением и эффектами).
- **Реальные 3D-активы из клиента игры (опционально):** при наличии установленного клиента War Thunder и `wt-scene-exporter` программа экспортирует объекты карты (здания, мосты, деревья) и 3D-модели техники в формате `.glb`.

### 2. Наложение боёв (Overlay Mode)

- **Мировые координаты Dagor `(X, Z)`:** треки и события хранятся и объединяются в метрах мира по ключу `level_id`. Разные варианты обрезки миникарт совпадают точно.
- **Сравнение 10+ боёв:** одновременное отображение десятков боёв на одной карте, настройка хвоста или полного маршрута, подсветка при наведении и режим изоляции выбранного боя (`Solo`).
- **Фильтры наложения:** фильтрация по команде, режиму миссии, технике игрока и боевому рейтингу (БР).
- **Тепловые карты:** визуализация плотности позиций и событий по слоям `enemies`, `allies`, `target`, `kills`, `deaths`, `killers` с регулировкой прозрачности.
- **Статистика и отслеживание по `UID`:** расчёт сводных показателей (`K / D / A / Захваты`, победы, K/D) и связывание боёв одного игрока по `UID`, даже если в серверном реплее скрыты ники.

### 3. Импорт реплеев и карты

- **Серверные реплеи (CDN):** многопоточная загрузка всех частей `0000.wrpl`..`00NN.wrpl` с `wt-game-replays.warthunder.com` по ссылке на реплей или по `SessionID`.
- **Локальные реплеи:** автоматический поиск папки `War Thunder\Replays`, фильтрация по картам и режимам, одиночный и пакетный импорт, загрузка `.wrpl` и `.zip` через браузер, а также апгрейд локального реплея до полного серверного в 1 клик.
- **Миникарты, высоты и каталоги:**
  - WebP-миникарты из проекта [WT-Plotter](https://github.com/Sgambe33/WT-Plotter) через `scripts/sync_maps.py`;
  - предзагруженные 3D-карты высот из [WT-MAP-ANALYZE](https://github.com/ShioUmiusi/WT-MAP-ANALYZE) через `scripts/sync_heightmaps.py`;
  - каталоги техники, БР, уровней и миссий из распакованного VROMFS через `scripts/build_catalog.py`.

---

## Стек технологий

- **Бэкенд:** Go `1.26` (без CGO, сборка на Windows без компилятора C), `github.com/maxsupermanhd/wrpl-inspector/v3`, `github.com/klauspost/compress`.
- **Фронтенд:** React `18`, TypeScript, Vite, HTML5 Canvas2D, Three.js.
- **3D-экспортёр (опционально):** Rust (`tools/wt-scene-exporter`) — извлекает 3D-сцены, высоты HM2 и модели техники `.glb` из установленного клиента War Thunder.
- **Скрипты (опционально):** Python `3.10+`.

---

## Быстрый старт

### Требования

- **Go 1.26** или выше.
- **Node.js 18** или выше и **npm**. В Windows PowerShell используйте `npm.cmd` вместо `npm`, чтобы избежать блокировки `npm.ps1` политикой выполнения.
- **Rust / Cargo** (необязательно). Нужен для сборки `wt-scene-exporter` (для экспорта 3D-объектов и `.glb`-моделей из установленной игры).
- **Python 3.10+** (необязательно). Нужен для скриптов синхронизации карт, высот и каталогов.

### 1. Клонируйте репозиторий

```bash
git clone https://github.com/1SDER1/WT-Tactical.git
cd WT-Tactical
```

### 2. Запуск готовыми скриптами

Скрипты автоматически проверяют зависимости, при наличии Cargo собирают `wt-scene-exporter`, собирают фронтенд и бэкенд, запускают сервер и открывают браузер.

**Windows:**
```powershell
.\start.bat
# или напрямую через PowerShell:
.\start.ps1
```

Основные флаги `start.ps1` / `start.bat`:
- `-Dev` — режим разработки (Go API на `:8090` + Vite dev server на `:5173`).
- `-Rebuild` — принудительная пересборка фронтенда, сервера и `wt-scene-exporter`.
- `-SyncMaps` — загрузить WebP-миникарты и 3D-высоты (`avg_*`) перед запуском.
- `-SkipExporter` — пропустить сборку `wt-scene-exporter`.
- `-NoBrowser` — не открывать браузер автоматически.
- `-Port 8090` — указать порт HTTP-сервера.

**Linux / macOS:**
```bash
chmod +x start.sh
./start.sh
```

Основные флаги `./start.sh`:
- `--dev` — режим разработки (Go API + Vite dev server на `:5173`).
- `--rebuild` — принудительная пересборка фронтенда, сервера и `wt-scene-exporter`.
- `--sync-maps` — загрузить WebP-миникарты и 3D-высоты (`avg_*`) перед запуском.
- `--skip-exporter` — пропустить сборку `wt-scene-exporter`.
- `--no-browser` — не открывать браузер автоматически.
- `--port 8090` — указать порт HTTP-сервера.

### 3. Ручная сборка и запуск

**Windows (PowerShell):**
```powershell
# 1. Соберите фронтенд
cd frontend; npm.cmd install; npm.cmd run build

# 2. (Опционально) Соберите 3D-экспортёр при наличии Rust
cd ..\tools\wt-scene-exporter; cargo build --release

# 3. Соберите и запустите Go-сервер
cd ..\..\backend; go build -o bin/wt-server.exe ./cmd/server; .\bin\wt-server.exe
```

**Linux / macOS:**
```bash
# 1. Соберите фронтенд
(cd frontend && npm install && npm run build)

# 2. (Опционально) Соберите 3D-экспортёр при наличии Rust
(cd tools/wt-scene-exporter && cargo build --release)

# 3. Соберите и запустите Go-сервер
(cd backend && go build -o bin/wt-server ./cmd/server && ./bin/wt-server)
```

Откройте **`http://localhost:8090`** в браузере.

#### Флаги `wt-server`
- `-addr :8090` — адрес и порт HTTP-сервера.
- `-data ../data` — папка для боёв, кэша реплеев, карт, 3D-сцен и индекса.
- `-static ../frontend/dist` — путь к собранному фронтенду.
- `-import-cached=true` — автоматически импортировать и обновлять кэшированные серверные реплеи из `data/raw/<hex16>/`.
- `-game-dir ""` — путь к папке с установленной игрой War Thunder (если пусто, определяется автоматически).

#### Режим разработки вручную (Vite)

```powershell
# Терминал 1: бэкенд
cd backend; go run ./cmd/server

# Терминал 2: фронтенд (Windows PowerShell)
cd frontend; npm.cmd run dev
```

Откройте `http://localhost:5173` в браузере. Vite проксирует запросы `/api` на `http://127.0.0.1:8090`.

---

## Дополнительные скрипты и утилиты

### Синхронизация миникарт (`scripts/sync_maps.py`)
Загружает `map_index.json` и WebP-миникарты из WT-Plotter в `data/catalog/` и `data/maps_webp/`:

```powershell
python scripts/sync_maps.py
# Только наземные карты (avg_*):
python scripts/sync_maps.py --avg-only
# Фильтр по названиям карт:
python scripts/sync_maps.py --maps avg_poland normandy
```

### Синхронизация 3D-карт высот (`scripts/sync_heightmaps.py`)
Загружает контуры рельефа из WT-MAP-ANALYZE и сохраняет компактные сетки высот в `data/heightmaps/`:

```powershell
python scripts/sync_heightmaps.py
# Только наземные карты (avg_*), размер сетки 128x128:
python scripts/sync_heightmaps.py --avg-only --grid 128
```

### Создание каталогов из VROMFS (`scripts/build_catalog.py`)
Читает распакованные файлы VROMFS из `data/unpacked/{char,aces,mis}` и создаёт каталоги в `data/catalog/`:
- `vehicles_catalog.json` — классы техники;
- `vehicles_br.json` — боевые рейтинги техники;
- `levels_catalog.json` — границы уровней;
- `missions_catalog.json` — зоны, точки захвата, барьеры и аэродромы миссий.

```powershell
python scripts/build_catalog.py
```

### Утилита `wrpl-inspect`
CLI-утилита для проверки разбора и загрузки серверных реплеев:

```powershell
cd backend
go run ./cmd/wrpl-inspect parse path/to/replay_or_dir
go run ./cmd/wrpl-inspect fetch <replay-url-or-session-id> [cache-dir]
```

---

## Проверка и тесты

**Windows (PowerShell):**
```powershell
cd backend; go test ./...
cd ../frontend; npm.cmd run build
```

**Linux / macOS:**
```bash
(cd backend && go test ./...)
(cd frontend && npm run build)
```

---

## Структура проекта

```text
WT-Tactical/
├── backend/
│   ├── cmd/
│   │   ├── server/              # HTTP-сервер (API и раздача frontend/dist)
│   │   └── wrpl-inspect/        # CLI-утилита для парсинга и загрузки .wrpl (parse, fetch)
│   └── internal/
│       ├── api/                 # Обработчики REST API (/api/battles, /api/import/*, /api/overlay, /api/maps/*)
│       ├── collector/           # Многопоточный загрузчик частей серверного реплея с CDN
│       ├── gamemaps/            # Интеграция с установленной игрой и 3D-экспортёром (gamedir.go, exporter.go)
│       ├── maps/                # Управление миникартами, каталогами и границами в мировых координатах
│       ├── model/               # Модели данных (BattleRecord, TrackPoint, BattleEvent, ProjectileTrack)
│       ├── parser/              # Парсер .wrpl (заголовки, части, телеметрия, камера, снаряды, миссии, БР)
│       └── store/               # Хранилище разобранных боёв и индекс (data/battles, data/index.json)
├── frontend/
│   ├── src/
│   │   ├── api/                 # Клиент REST API
│   │   ├── canvas/              # 2D/3D движки (renderer.ts, projection.ts, vehicleIcons.ts, scene3d.ts, terrain3d.ts, vehicleModels3d.ts, TacticalMapCanvas.tsx)
│   │   ├── components/          # Интерфейс (BattleSidebar.tsx, Header.tsx, HelpDrawer.tsx, ImportModal.tsx, RightPanel.tsx, TimelineBar.tsx, VehicleClassIcon.tsx)
│   │   ├── types/               # Типы TypeScript для API
│   │   └── utils/               # Форматирование, цвета, разбор ссылок
│   ├── package.json
│   └── vite.config.ts
├── tools/
│   └── wt-scene-exporter/       # Rust-утилита для экспорта 3D-сцен, HM2-высот и моделей техники (.glb)
├── scripts/
│   ├── sync_maps.py             # Загрузка WebP-миникарт и map_index.json
│   ├── sync_heightmaps.py       # Загрузка и подготовка 3D-карт высот из WT-MAP-ANALYZE
│   └── build_catalog.py         # Создание JSON-каталогов из распакованных файлов VROMFS
├── start.bat                    # Лаунчер для Windows (обёртка над start.ps1)
├── start.ps1                    # Скрипт сборки и запуска для Windows
├── start.sh                     # Скрипт сборки и запуска для Linux/macOS
├── .gitignore
├── LICENSE                      # Лицензия MIT
└── README.md
```

---

## Правовая информация

- Это неофициальный проект сообщества. Он не связан с **Gaijin Entertainment** и не одобрен ею. **War Thunder** — зарегистрированный товарный знак Gaijin Entertainment.
- Файл `.gitignore` исключает папку `data/` из Git. Локальные реплеи, кэш `raw/`, разобранные бои `battles/`, файл `index.json`, карты, 3D-сцены и распакованные файлы не попадают в репозиторий.

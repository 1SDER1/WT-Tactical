import React, { useEffect, useRef, useState } from 'react';

export interface HelpDrawerProps {
  open: boolean;
  onClose: () => void;
}

interface HelpSlideMeta {
  id: string;
  shortTitle: string;
  title: string;
  render: () => React.ReactNode;
}

const HELP_SLIDES: HelpSlideMeta[] = [
  {
    id: 'overview',
    shortTitle: '1. Обзор',
    title: 'Обзор и режимы работы',
    render: () => (
      <div className="help-slide-content">
        <div className="help-card">
          <h4 className="help-card-title">Что такое WT Tactical</h4>
          <p className="help-text">
            Инструмент тактического анализа реплеев War Thunder в реальных мировых координатах{' '}
            <strong>Dagor (X, Z, Y)</strong>. Хранение и наложение траекторий выполняются в метрах карты,
            поэтому разные миссии на одной локации совпадают без искажений масштаба.
          </p>
          <div className="help-legend">
            <span className="help-legend-item">
              <span className="help-swatch help-swatch-gold" />
              Целевой игрок / килы
            </span>
            <span className="help-legend-item">
              <span className="help-swatch help-swatch-cyan" />
              Союзники
            </span>
            <span className="help-legend-item">
              <span className="help-swatch help-swatch-red" />
              Противники / смерти
            </span>
            <span className="help-legend-item">
              <span className="help-swatch help-swatch-green" />
              Захваты зон
            </span>
          </div>
        </div>

        <div className="help-card">
          <h4 className="help-card-title">Два режима в верхней панели</h4>
          <ul className="help-list">
            <li>
              <strong>«Разбор боя»</strong> — полная картина одного боя: движение техники, конусы взгляда,
              траектории выстрелов и боеприпасов, события и динамический захват зон.
            </li>
            <li>
              <strong>«Наложение боёв»</strong> — сравнение 10+ боёв на одной карте для поиска частых
              разъездов, огневых позиций и тепловых карт активности.
            </li>
          </ul>
        </div>

        <div className="help-card">
          <h4 className="help-card-title">Левая библиотека боёв</h4>
          <ul className="help-list">
            <li>
              Поиск по нику игрока, фильтрация по карте, режиму (<code>РБ</code> /{' '}
              <code>АБ</code> / <code>СБ</code>) и источнику (<code>Все</code> /{' '}
              <code>Серверные</code> / <code>Локальные</code>), а также сортировка по дате,
              длительности боя и источнику.
            </li>
            <li>
              Расширенные фильтры библиотеки (<strong>БР</strong>, вариант миссии, исход,
              авиация/снаряды) и кнопка <strong>«Очистить»</strong> для удаления отфильтрованных
              или всех боёв.
            </li>
            <li>
              Честная маркировка телеметрии: <strong>«Серверный»</strong> (все игроки на всей карте) vs{' '}
              <strong>«Локальный»</strong> (только техника в радиусе видимости клиента).
            </li>
            <li>
              Кнопка <strong>«Скачать серверный»</strong> в карточке локального боя позволяет в один клик
              догрузить полную серверную версию с CDN по известному <code>SessionID</code>.
            </li>
            <li>
              Если в библиотеке остались старые локальные реплеи без обновлённой 3D-телеметрии,
              появится кнопка <strong>«↻ Обновить»</strong> для их автоматического перепарсинга.
            </li>
          </ul>
        </div>
      </div>
    ),
  },
  {
    id: 'import',
    shortTitle: '2. Импорт',
    title: 'Импорт реплеев и карт',
    render: () => (
      <div className="help-slide-content">
        <div className="help-card">
          <h4 className="help-card-title">Серверный реплей (CDN)</h4>
          <ul className="help-list">
            <li>
              Вставьте ссылку вида <code>warthunder.com/.../replay/&lt;id&gt;</code> или 16-значный{' '}
              <code>SessionID</code> во вкладке «По ссылке».
            </li>
            <li>
              Все части <code>0000.wrpl..00NN.wrpl</code> скачиваются с CDN автоматически без авторизации
              и объединяются с проверкой целостности.
            </li>
          </ul>
        </div>

        <div className="help-card">
          <h4 className="help-card-title">Локальные реплеи (ПК)</h4>
          <ul className="help-list">
            <li>
              Автопоиск стандартной папки <code>War Thunder\Replays</code> с возможностью указать свой путь.
            </li>
            <li>
              Фильтры по карте и танковым боям, импорт одного боя или пакетный импорт всех отфильтрованных
              реплеев.
            </li>
          </ul>
        </div>

        <div className="help-card">
          <h4 className="help-card-title">Загрузка файлов и демо-режим</h4>
          <ul className="help-list">
            <li>
              Перетащите файлы <code>.wrpl</code> (включая набор частей) или <code>.zip</code>-архив в зону
              загрузки.
            </li>
            <li>
              Для быстрого ознакомления доступна генерация демонстрационных боёв с полной телеметрией.
            </li>
          </ul>
        </div>

        <div className="help-card">
          <h4 className="help-card-title">Карты и подложки</h4>
          <ul className="help-list">
            <li>
              Переключение масштаба <strong>«Танки» / «Авиация»</strong> на панели карты адаптирует границы
              обзора под наземный бой или воздушную зону с аэродромами.
            </li>
            <li>
              Кнопка <strong>«Захватить карту (8111)»</strong> считывает актуальную миникарту прямо из
              запущенного клиента игры (<code>localhost:8111</code>).
            </li>
            <li>
              Кнопка <strong>«Загрузить PNG карты»</strong> позволяет вручную привязать изображение
              миникарты к выбранной локации.
            </li>
          </ul>
        </div>
      </div>
    ),
  },
  {
    id: 'map-2d-3d',
    shortTitle: '3. 2D и 3D',
    title: '2D и 3D тактическая карта',
    render: () => (
      <div className="help-slide-content">
        <div className="help-card">
          <h4 className="help-card-title">Переключение режима проекции</h4>
          <p className="help-text">
            Используйте переключатель <strong>2D / 3D</strong> в левом верхнем углу карты или нажмите{' '}
            <kbd>3</kbd> для мгновенного перехода между плоской схемой и объёмной сценой.
          </p>
        </div>

        <div className="help-card">
          <h4 className="help-card-title">Управление в 2D</h4>
          <div className="help-kbd-table">
            <div className="help-kbd-row">
              <span className="help-kbd-keys">
                <kbd>ЛКМ</kbd>
              </span>
              <span>Перетаскивание (панорамирование) карты</span>
            </div>
            <div className="help-kbd-row">
              <span className="help-kbd-keys">
                <kbd>Колесо</kbd>
              </span>
              <span>Плавное масштабирование к положению курсора</span>
            </div>
            <div className="help-kbd-row">
              <span className="help-kbd-keys">
                <kbd>Двойной клик</kbd> / <kbd>R</kbd>
              </span>
              <span>Сброс масштаба и центрирование карты</span>
            </div>
          </div>
        </div>

        <div className="help-card">
          <h4 className="help-card-title">Управление в 3D</h4>
          <div className="help-kbd-table">
            <div className="help-kbd-row">
              <span className="help-kbd-keys">
                <kbd>ЛКМ</kbd>
              </span>
              <span>Вращение камеры вокруг карты (орбита и наклон)</span>
            </div>
            <div className="help-kbd-row">
              <span className="help-kbd-keys">
                <kbd>ПКМ</kbd> / <kbd>Shift</kbd> + <kbd>ЛКМ</kbd>
              </span>
              <span>Сдвиг (панорамирование) центра обзора по карте</span>
            </div>
            <div className="help-kbd-row">
              <span className="help-kbd-keys">
                <kbd>Колесо</kbd>
              </span>
              <span>Приближение и отдаление камеры</span>
            </div>
          </div>
          <p className="help-text">
            В 3D-панели доступны пресеты вида (<strong>«Сверху»</strong>, <strong>«3D»</strong>,{' '}
            <strong>«Горизонт»</strong>) и регулятор <strong>Масштаб высоты (1x / 2x / 3x)</strong> для
            наглядного разделения эшелонов авиации и ракет.
          </p>
        </div>

        <div className="help-card">
          <h4 className="help-card-title">Единое пространство и фокус камеры</h4>
          <p className="help-text">
            Вся тактическая сцена — это <strong>один бесшовный мир без границ</strong>: вы можете свободно
            отдалять камеру от танкового квадрата до дальних аэродромов в 2D и 3D. Кнопки{' '}
            <strong>«Танки»</strong> и <strong>«Авиация»</strong> на панели карты фокусируют и сбрасывают
            камеру на наземное поле боя или на весь воздушный театр.
          </p>
        </div>

        <div className="help-card">
          <h4 className="help-card-title">Линейка и 3D-замер (<kbd>M</kbd>)</h4>
          <p className="help-text">
            Нажмите <kbd>M</kbd> или кнопку <strong>«Линейка»</strong>, затем кликните две точки на карте
            (работает привязка к юнитам и самолётам). Инструмент покажет горизонтальную дистанцию, азимут,
            наклонную 3D-дистанцию, перепад высот <code>ΔH</code> и угол возвышения.
          </p>
        </div>

        <div className="help-card">
          <h4 className="help-card-title">Что отображается в 3D</h4>
          <ul className="help-list">
            <li>
              <strong>Авиация и высота:</strong> объёмные траектории самолётов и вертолётов с
              вертикальными линиями-проекциями на землю и меткой высоты <code>H ... м</code>.
            </li>
            <li>
              <strong>Боеприпасы в 3D:</strong> бомбы и УАБ, ЗУР и ПТУР, НАР и параболические траектории
              танковых/пушечных выстрелов.
            </li>
            <li>
              <strong>Тактический слой:</strong> иконки классов техники, конусы взгляда, зоны{' '}
              <code>A / B / C</code> с динамическим статусом захвата, барьеры (границы карты) и аэродромы.
            </li>
          </ul>
        </div>
      </div>
    ),
  },
  {
    id: 'timeline-trail',
    shortTitle: '4. Таймлайн',
    title: 'Таймлайн, скорость и режим следа',
    render: () => (
      <div className="help-slide-content">
        <div className="help-card">
          <h4 className="help-card-title">Шкала времени и события</h4>
          <ul className="help-list">
            <li>
              Кнопка воспроизведения (<kbd>Пробел</kbd>) запускает и останавливает проигрывание боя.
            </li>
            <li>
              На шкале времени отмечены ключевые события: килы (золото), смерти (красный) и захваты точек
              (зелёный).
            </li>
            <li>
              Клик по любому маркеру события на карте или по строке в <strong>«Ленте событий»</strong>{' '}
              мгновенно переносит время к этому моменту.
            </li>
            <li>
              Над таймлайном расположен <strong>«График хода боя»</strong> — кривая живых союзников и
              противников во времени; клик по графику также переносит время в нужную точку.
            </li>
          </ul>
          <div className="help-legend">
            <span className="help-legend-item">
              <span className="help-swatch help-swatch-gold" />
              Кил / фраг
            </span>
            <span className="help-legend-item">
              <span className="help-swatch help-swatch-red" />
              Потеря / смерть
            </span>
            <span className="help-legend-item">
              <span className="help-swatch help-swatch-green" />
              Захват зоны
            </span>
          </div>
        </div>

        <div className="help-card">
          <h4 className="help-card-title">Ползунок скорости (0.01x – 10x)</h4>
          <ul className="help-list">
            <li>
              Логарифмическая шкала обеспечивает плавную точность при сильном замедлении и широкий диапазон
              ускорения.
            </li>
            <li>
              <code>0.01x – 0.5x</code> — детальный разбор пусков ракет, сбросов бомб и дуэльных
              перестрелок.
            </li>
            <li>
              <code>2x – 10x</code> — быстрый просмотр общего разъезда и позиционных манёвров.
            </li>
            <li>
              Нажмите на текущее числовое значение скорости рядом с ползунком, чтобы мгновенно сбросить
              темп на <code>1x</code>.
            </li>
          </ul>
        </div>

        <div className="help-card">
          <h4 className="help-card-title">Настраиваемый режим следа</h4>
          <p className="help-text">
            Выберите режим <strong>«След»</strong> в правой панели и задайте длительность окна в
            секундах. Ограничение действует <strong>на все действия</strong>: маршруты техники, выстрелы,
            боеприпасы, события и трупы подбитой техники автоматически исчезают по истечении указанного
            времени.
          </p>
        </div>
      </div>
    ),
  },
  {
    id: 'filters-overlay',
    shortTitle: '5. Слои и анализ',
    title: 'Фильтры, слои и «Наложение боёв»',
    render: () => (
      <div className="help-slide-content">
        <div className="help-card">
          <h4 className="help-card-title">В режиме «Разбор боя»</h4>
          <ul className="help-list">
            <li>
              Выбор целевого игрока (подсвечивается золотым цветом), быстрый тумблер{' '}
              <strong>«Только целевой игрок»</strong> и режим <strong>«Только отряд»</strong>{' '}
              (зелёная подсветка соотрядников).
            </li>
            <li>
              Массовое включение/выключение союзников и противников, а также индивидуальные чекбоксы для
              каждого участника боя.
            </li>
            <li>
              Управление слоями карты: фильтры типов техники <strong>«Наземка / Авиация»</strong>, конусы
              взгляда, выстрелы с подфильтрами боеприпасов (<code>ЗУР/ПТУР</code>,{' '}
              <code>Бомбы/УАБ</code>, <code>Ракеты</code>, <code>Выстрелы</code>), трупы техники, зоны
              захвата, барьеры карты и аэродромы.
            </li>
          </ul>
        </div>

        <div className="help-card">
          <h4 className="help-card-title">В режиме «Наложение боёв»</h4>
          <ul className="help-list">
            <li>
              Отметьте чекбоксами несколько боёв одной карты в левой библиотеке.
            </li>
            <li>
              Укажите ник или <code>UID</code> игрока — поиск по <code>UID</code> находит игрока даже в
              боях, где ник был скрыт настройкой приватности.
            </li>
            <li>
              Строгий выбор одного <strong>Варианта миссии</strong> без смешивания разных раскладок
              точек.
            </li>
          </ul>
        </div>

        <div className="help-card">
          <h4 className="help-card-title">Аналитика и тепловые карты</h4>
          <ul className="help-list">
            <li>
              Фильтры по географической <strong>Стороне спауна</strong> (<code>ЮЗ / СВ</code> и т.д.),
              режиму миссии и классу/типу техники с общей сводкой <code>K/D</code> и процента побед.
            </li>
            <li>
              <strong>Тепловые карты (Heatmap)</strong>: плотность позиций врагов, союзников и собственного
              следа, а также боевые карты <strong>«Мои килы»</strong>, <strong>«Мои смерти»</strong> и{' '}
              <strong>«Откуда убили»</strong> с настройкой прозрачности.
            </li>
            <li>
              При наведении на бой в списке подсвечивается его трек; кнопка <strong>«Только этот»</strong>{' '}
              изолирует трек, а <strong>«Разбор →»</strong> сразу открывает этот бой в режиме детального
              разбора.
            </li>
          </ul>
        </div>
      </div>
    ),
  },
  {
    id: 'hotkeys-tips',
    shortTitle: '6. Клавиши',
    title: 'Горячие клавиши и советы',
    render: () => (
      <div className="help-slide-content">
        <div className="help-card">
          <h4 className="help-card-title">Горячие клавиши</h4>
          <div className="help-kbd-table">
            <div className="help-kbd-row">
              <span className="help-kbd-keys">
                <kbd>Пробел</kbd>
              </span>
              <span>Воспроизведение / пауза таймлайна</span>
            </div>
            <div className="help-kbd-row">
              <span className="help-kbd-keys">
                <kbd>R</kbd>
              </span>
              <span>Сброс камеры (масштаб, сдвиг и наклон в 3D)</span>
            </div>
            <div className="help-kbd-row">
              <span className="help-kbd-keys">
                <kbd>3</kbd>
              </span>
              <span>Быстрое переключение 2D / 3D</span>
            </div>
            <div className="help-kbd-row">
              <span className="help-kbd-keys">
                <kbd>M</kbd>
              </span>
              <span>Включить / выключить инструмент «Линейка»</span>
            </div>
            <div className="help-kbd-row">
              <span className="help-kbd-keys">
                <kbd>F1</kbd> / <kbd>?</kbd>
              </span>
              <span>Открыть / закрыть помощник</span>
            </div>
            <div className="help-kbd-row">
              <span className="help-kbd-keys">
                <kbd>←</kbd> / <kbd>→</kbd>
              </span>
              <span>Переключение слайдов помощника</span>
            </div>
            <div className="help-kbd-row">
              <span className="help-kbd-keys">
                <kbd>Esc</kbd>
              </span>
              <span>Закрыть помощник или модальное окно</span>
            </div>
          </div>
        </div>

        <div className="help-card help-tip">
          <h4 className="help-card-title">Практические советы</h4>
          <ul className="help-list">
            <li>
              Для детального разбора пусков ЗУР, сбросов УАБ и воздушных манёвров включите масштаб{' '}
              <strong>«Авиация»</strong>, режим <strong>3D</strong> (с масштабом высоты <code>2x</code>{' '}
              или <code>3x</code>) и замедление <code>0.1x–0.25x</code>.
            </li>
            <li>
              В затяжных боях используйте режим <strong>«След»</strong> (например, <code>30–60</code> сек) —
              старые выстрелы, маршруты и трупы будут исчезать, сохраняя карту читаемой.
            </li>
            <li>
              В «Наложении боёв» фильтруйте по <code>UID</code> и стороне спауна (<code>К1/К2</code>), чтобы
              сравнивать свои тайминги выезда на ключевые позиции при одинаковом респауне.
            </li>
          </ul>
        </div>
      </div>
    ),
  },
];

export function HelpDrawer({ open, onClose }: HelpDrawerProps) {
  const [slideIndex, setSlideIndex] = useState(0);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const totalSlides = HELP_SLIDES.length;
  const currentSlide = HELP_SLIDES[slideIndex] ?? HELP_SLIDES[0];
  const isFirst = slideIndex === 0;
  const isLast = slideIndex === totalSlides - 1;

  useEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0;
    }
  }, [slideIndex, open]);

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        setSlideIndex((prev) => (prev < totalSlides - 1 ? prev + 1 : prev));
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        setSlideIndex((prev) => (prev > 0 ? prev - 1 : prev));
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose, totalSlides]);

  const handlePrev = () => {
    setSlideIndex((prev) => (prev > 0 ? prev - 1 : prev));
  };

  const handleNext = () => {
    if (isLast) {
      onClose();
      return;
    }
    setSlideIndex((prev) => (prev < totalSlides - 1 ? prev + 1 : prev));
  };

  return (
    <div
      className={`help-drawer-backdrop ${open ? 'is-open' : ''}`}
      onClick={onClose}
      aria-hidden={!open}
    >
      <aside
        className={`help-drawer ${open ? 'is-open' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="help-drawer-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="help-drawer-header">
          <div className="help-drawer-heading">
            <h3 id="help-drawer-title" className="help-drawer-title">
              Помощник WT Tactical
            </h3>
            <span className="help-drawer-subtitle">
              Слайд {slideIndex + 1} из {totalSlides}
            </span>
          </div>
          <button
            type="button"
            className="icon-btn help-close-btn"
            onClick={onClose}
            aria-label="Закрыть помощник"
            title="Закрыть (Esc)"
          >
            ×
          </button>
        </div>

        <div className="help-slide-tabs" role="tablist" aria-label="Разделы руководства">
          {HELP_SLIDES.map((slide, idx) => (
            <button
              key={slide.id}
              type="button"
              role="tab"
              aria-selected={idx === slideIndex}
              className={`help-slide-tab ${idx === slideIndex ? 'active' : ''}`}
              onClick={() => setSlideIndex(idx)}
            >
              {slide.shortTitle}
            </button>
          ))}
        </div>

        <div className="help-slide-body" ref={bodyRef}>
          <h4 className="help-slide-title">{currentSlide.title}</h4>
          {currentSlide.render()}
        </div>

        <div className="help-drawer-footer">
          <button
            type="button"
            className="btn btn-secondary help-nav-btn"
            onClick={handlePrev}
            disabled={isFirst}
          >
            ← Назад
          </button>

          <div className="help-dots" aria-label="Индикатор слайдов">
            {HELP_SLIDES.map((slide, idx) => (
              <button
                key={slide.id}
                type="button"
                className={`help-dot ${idx === slideIndex ? 'active' : ''}`}
                onClick={() => setSlideIndex(idx)}
                aria-label={`Слайд ${idx + 1}: ${slide.title}`}
                aria-current={idx === slideIndex ? 'step' : undefined}
              />
            ))}
          </div>

          <button
            type="button"
            className="btn btn-primary help-nav-btn"
            onClick={handleNext}
          >
            {isLast ? 'Готово' : 'Далее →'}
          </button>
        </div>
      </aside>
    </div>
  );
}

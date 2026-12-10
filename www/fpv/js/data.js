// Справочники игры «Перехватчик». Всё вымышленное, всё бесплатно.
// Единицы условные: масса ~ кг, тяга ~ в единицах веса, батарея в «ёмкости».

export const G = 24; // игровая гравитация (подобрана под аркадный полёт)

// ДРОНЫ. Вес и тяга реально влияют на полёт (physics.js).
export const DRONES = [
  {
    id: 'osa', name: '«Оса»', cls: 'Лёгкий перехватчик',
    desc: 'Лёгкий и вёрткий. Разгоняется мгновенно, но хлипкий и мало несёт.',
    frameMass: 0.45, batteryMass: 0.25, battery: 100,
    thrust: 42,          // суммарная тяга моторов
    agility: 11,         // отзывчивость по крену/тангажу
    yawRate: 3.2,
    maxPayload: 0.7,     // сверх этого — не взлетает нормально
    hp: 55, color: 0xff7a1a,
  },
  {
    id: 'shmel', name: '«Шмель»', cls: 'Средний',
    desc: 'Золотая середина. Уверенно несёт ракеты, держит удар.',
    frameMass: 0.8, batteryMass: 0.5, battery: 170,
    thrust: 70, agility: 8, yawRate: 2.6, maxPayload: 1.6,
    hp: 90, color: 0xffc23a,
  },
  {
    id: 'medved', name: '«Медведь»', cls: 'Тяжёлый',
    desc: 'Летающий грузовик. Инертный, зато тащит тяжёлое оружие и живучий.',
    frameMass: 1.6, batteryMass: 0.9, battery: 280,
    thrust: 120, agility: 5.2, yawRate: 1.9, maxPayload: 3.2,
    hp: 150, color: 0x8ad0ff,
  },
];

// КАМЕРЫ — угол обзора и наклон (как на реальном FPV, но влияет только на картинку).
export const CAMERAS = [
  { id: 'wide', name: 'Широкая', fov: 95, tilt: 12, desc: 'Большой обзор, видно манёвр.' },
  { id: 'std',  name: 'Стандарт', fov: 78, tilt: 18, desc: 'Баланс обзора и дальности.' },
  { id: 'zoom', name: 'Дальняя', fov: 58, tilt: 22, desc: 'Узкий угол, зато цель крупнее.' },
];

// ОРУЖИЕ (вымышленное). mass идёт в полезную нагрузку и утяжеляет дрон.
export const WEAPONS = [
  {
    id: 'laser', name: 'Лазер', mass: 0.3, energy: 6,
    kind: 'beam', dps: 55, range: 120, color: 0xff3b6b,
    desc: 'Лёгкий, мгновенный луч. Малый урон, зато почти не весит.',
  },
  {
    id: 'plasma', name: 'Автопушка', mass: 0.8, energy: 5,
    kind: 'bolt', damage: 42, speed: 120, rof: 7, range: 150, color: 0xffd23a,
    desc: 'Скорострельная автопушка — бьёт очередями. Универсальное оружие.',
  },
  {
    id: 'rocket', name: 'Ракеты', mass: 1.8, energy: 7,
    kind: 'rocket', damage: 150, splash: 3.5, speed: 75, rof: 1.1, range: 160, color: 0xff5a3a,
    desc: 'Тяжёлые, с небольшим разлётом. Сильно утяжеляют дрон.',
  },
  {
    id: 'emp', name: 'ЭМИ-заряд', mass: 1.0, energy: 14,
    kind: 'emp', damage: 25, splash: 10, speed: 60, rof: 0.7, range: 120, color: 0x8ab4ff,
    desc: 'Глушит электронику: турели и сканеры врага замолкают на время.',
  },
  {
    id: 'strike', name: 'Ударный ФПВ', mass: 1.4, energy: 0,
    kind: 'kamikaze', damage: 420, splash: 9, charges: 5, color: 0xff3030,
    desc: 'Одноразовый ударный дрон. Пикируй в колонну и жми огонь — мощная детонация. Заряды ограничены.',
  },
];

// ТИПЫ ВРАЖЕСКИХ МАШИН колонны. parts — игровые уязвимые узлы (вымышленные).
// Узлы абстрактны: «антенна», «генератор щита», «ядро» — это игровые цели, не инструкция.
// Враги — армия: пехота в военной форме + бронетехника.
export const ENEMIES = {
  soldier: { name: 'Пехота', infantry: true, model: 'people/character-a.glb', scale: 2.3, hp: 45, speed: 3.2,
             color: 0x3f5233, reward: 8, note: 'Солдаты наступают пешим строем.' },
  squad:   { name: 'Штурмовик', infantry: true, model: 'people/character-d.glb', scale: 2.4, hp: 70, speed: 3.6,
             color: 0x4a5a2e, rifle: true, reward: 12 },
  scout:   { name: 'Разведмашина',  model: 'cars/van.glb',   scale: 2.2, hp: 90,  speed: 8, color: 0x4b5a32,
             turret: 'light', reward: 15 },
  machine: { name: 'БМП', model: 'cars/suv.glb', scale: 2.5, hp: 200, speed: 5.5, color: 0x3f4a2a,
             turret: 'heavy', reward: 25 },
  hauler:  { name: 'Тягач', model: 'cars/truck.glb', scale: 2.7, hp: 320, speed: 4, color: 0x44502c,
             turret: 'heavy', reward: 40 },
  scanner: { name: 'РЛС-машина', model: 'space/satelliteDish_large.glb', scale: 4, hp: 150, speed: 3.6, color: 0x4a6a3a,
             weak: 'dish', reward: 45,
             note: 'Пока жива — наводит на вас огонь всей колонны. Сбейте антенну.' },
  shield:  { name: 'Генератор щита', model: 'space/machine_generator.glb', scale: 4.5, hp: 220, speed: 3.2, color: 0x4a7a4a,
             weak: 'core', aura: 22, reward: 55,
             note: 'Прикрывает колонну щитом. Уничтожьте — щиты вокруг падают.' },
  carrier: { name: 'Командный носитель', model: 'space/hangar_largeA.glb', scale: 5, hp: 540, speed: 2.2, color: 0x3a4424,
             turret: 'heavy', boss: true, reward: 160,
             note: 'Тяжёлый командный носитель. Снимите турели и щиты, затем бейте ядро.' },
};

// УРОВНИ: от лёгкого патруля до полной колонны с носителем.
export const LEVELS = [
  { name: 'Разведка боем', wave: [['soldier',6],['scout',2]], intro: 'Передовой отряд пехоты прощупывает оборону. Не пропустите солдат к городу.' },
  { name: 'Пехотная рота', wave: [['soldier',8],['squad',4],['scout',2]], intro: 'Пошла пехота строем. Поддержите наземное сопротивление с воздуха.' },
  { name: 'Броня пошла',   wave: [['soldier',6],['squad',4],['machine',3]], intro: 'За пехотой — БМП. У машин сверху турели: сбивайте их в первую очередь.' },
  { name: 'Глаза армии',   wave: [['soldier',6],['squad',4],['machine',3],['scanner',1]], intro: 'С колонной идёт РЛС-машина. Пока антенна цела — по вам бьёт вся колонна.' },
  { name: 'Под щитом',     wave: [['squad',6],['machine',4],['hauler',2],['shield',1]], intro: 'Генератор накрывает колонну щитом. Снимите его — и техника станет уязвима.' },
  { name: 'Штурм города',  wave: [['soldier',8],['squad',6],['machine',4],['hauler',2],['scanner',1],['shield',1]], intro: 'Полноценный штурм армии. Город держится на сопротивлении.' },
  { name: 'Командный носитель', wave: [['squad',6],['machine',3],['hauler',3],['scanner',1],['shield',1],['carrier',1]], intro: 'Подошёл командный носитель. Это финал обороны.' },
];

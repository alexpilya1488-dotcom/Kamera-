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
    id: 'plasma', name: 'Плазма', mass: 0.8, energy: 9,
    kind: 'bolt', damage: 60, speed: 90, rof: 3.5, range: 140, color: 0x66ffcc,
    desc: 'Средние сгустки плазмы. Универсальное оружие.',
  },
  {
    id: 'rocket', name: 'Ракеты', mass: 1.8, energy: 7,
    kind: 'rocket', damage: 160, splash: 7, speed: 70, rof: 1.1, range: 160, color: 0xff5a3a,
    desc: 'Тяжёлые, с разлётом урона. Сильно утяжеляют дрон.',
  },
  {
    id: 'emp', name: 'ЭМИ-заряд', mass: 1.0, energy: 14,
    kind: 'emp', damage: 25, splash: 10, speed: 60, rof: 0.7, range: 120, color: 0x8ab4ff,
    desc: 'Глушит электронику: турели и сканеры врага замолкают на время.',
  },
];

// ТИПЫ ВРАЖЕСКИХ МАШИН колонны. parts — игровые уязвимые узлы (вымышленные).
// Узлы абстрактны: «антенна», «генератор щита», «ядро» — это игровые цели, не инструкция.
export const ENEMIES = {
  scout:   { name: 'Разведчик',  model: 'cars/van.glb',   scale: 2.2, hp: 60,  speed: 9, color: 0xcc4444,
             turret: 'light', reward: 10 },
  machine: { name: 'Боевая машина', model: 'cars/suv.glb', scale: 2.4, hp: 130, speed: 6, color: 0xbb3333,
             turret: 'heavy', reward: 20 },
  hauler:  { name: 'Транспортёр', model: 'cars/truck.glb', scale: 2.6, hp: 220, speed: 4.5, color: 0x993333,
             turret: 'heavy', reward: 35 },
  scanner: { name: 'Сканер',     model: 'space/satelliteDish_large.glb', scale: 4, hp: 110, speed: 4, color: 0x44aacc,
             weak: 'dish', reward: 40,
             note: 'Пока жив — наводит на вас огонь всей колонны. Сбейте тарелку.' },
  shield:  { name: 'Генератор щита', model: 'space/machine_generator.glb', scale: 4.5, hp: 160, speed: 3.5, color: 0x66ccff,
             weak: 'core', aura: 22, reward: 50,
             note: 'Прикрывает соседей щитом. Уничтожьте — щиты вокруг падают.' },
  carrier: { name: 'Носитель', model: 'space/hangar_largeA.glb', scale: 5, hp: 420, speed: 2.4, color: 0x7a2a2a,
             turret: 'heavy', boss: true, reward: 150,
             note: 'Тяжёлый командный носитель. Снимите турели и щиты, затем бейте ядро.' },
};

// УРОВНИ: от лёгкого патруля до полной колонны с носителем.
export const LEVELS = [
  { name: 'Патруль на окраине', wave: [['scout',4]], scanners: 0, intro: 'Разведчики прощупывают оборону. Не пропустите их к городу.' },
  { name: 'Первая колонна',     wave: [['scout',4],['machine',3]], scanners: 0, intro: 'Пошла техника. У машин сверху турели — сбивайте их в первую очередь.' },
  { name: 'Глаза колонны',      wave: [['scout',3],['machine',3],['scanner',1]], intro: 'С колонной идёт сканер. Пока он цел — по вам бьёт вся колонна.' },
  { name: 'Под щитом',          wave: [['machine',4],['hauler',2],['shield',1]], intro: 'Генератор накрывает колонну щитом. Снимите его — и машины станут уязвимы.' },
  { name: 'Штурм города',       wave: [['scout',4],['machine',4],['hauler',2],['scanner',1],['shield',1]], intro: 'Полноценный штурм. Город держится на сопротивлении — помогите с воздуха.' },
  { name: 'Носитель',           wave: [['machine',3],['hauler',3],['scanner',1],['shield',1],['carrier',1]], intro: 'Подошёл командный носитель. Это финал обороны.' },
];

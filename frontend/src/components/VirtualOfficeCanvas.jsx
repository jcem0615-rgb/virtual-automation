// Phaser owns this canvas. React mounts it once and never re-renders it —
// data goes in through scene.syncAgents(agents). To add a visual state,
// extend applyStatus().
//
// Each agent is a little articulated figure. applyStatus() decides what a
// status makes it do: sit and work at its own desk, stand beside the desk when
// a draft needs you, take a break in the pantry or the lobby when it is idle,
// or stop dead when it is paused. Behaviour follows `status` only, so what you
// see is always what the database says.
import { useEffect, useRef } from 'react';
import Phaser from 'phaser';

// The floor the room was drawn for. A wide screen gets exactly this: five
// desks across, two rows, the lounge and the pantry side by side under the
// windows. A phone cannot hold that — 1100px squeezed into 390 makes the
// nameplates unreadable — so below NARROW_AT the same room is rebuilt two
// desks across and taller, and the page scrolls down instead of across.
const DESIGN_W = 1100;
const DESIGN_H = 700;
const NARROW_AT = 560;
const NARROW_CELL_H = 188;   // one desk row on a phone, with its aisle

// avatar_sprite_key only selects a colour; the figures are drawn from primitives.
const SPRITE_COLOURS = {
  staff_amber: 0xf59e0b,
  staff_rose: 0xf43f5e,
  staff_sky: 0x38bdf8,
  staff_lime: 0x84cc16,
  staff_violet: 0xa78bfa,
  staff_slate: 0x94a3b8,
  staff_teal: 0x2dd4bf,
  staff_red: 0xef4444,
  staff_orange: 0xfb923c,
  staff_emerald: 0x34d399,
  staff_cyan: 0x22d3ee,
  staff_default: 0x64748b,
};

const SKIN_TONES = [0xf2d2b6, 0xe0b38c, 0xc68963, 0x9c6240];
const TROUSERS = 0x334155;

// The fit-out that every floor shares: the woods, the upholstery, the
// greenery. What changes between floors is in FLOOR_THEMES below.
const FINISH = {
  walnut: 0x8a5c36,
  walnutDark: 0x603d22,
  brass: 0xc9a227,
  brassDim: 0x97771b,
  leather: 0x9a6c4a,
  leatherDark: 0x6d4a32,
  sofa: 0x7e8ba3,
  sofaLight: 0x99a5ba,
  sofaDark: 0x5a6579,
  chair: 0x3b4458,
  chairDark: 0x272e3d,
  counter: 0xeceff4,
  counterDark: 0xb9c0cb,
  counterEdge: 0xf8fafc,
  cabinet: 0x8a6243,
  cabinetDark: 0x5f4430,
  pot: 0xb5724a,
  potDark: 0x8a5436,
  plant: 0x3fae5e,
  plantDark: 0x2c7e45,
};

/**
 * What a floor is made of. Same ten desks everywhere, but an electrical
 * contractor's office is not a salon with different names on the desks, so
 * the boards, the walls, the accent and the one piece of kit that says what
 * the business does all come from its line of work.
 */
const FLOOR_THEMES = {
  electrical: {
    floor: 0xc49a6c, floorAlt: 0xb88d5f, floorSeam: 0x8f6a44,
    wall: 0xd9d3c7, wallDark: 0xb9b2a4, frame: 0x6f7a86,
    sky: 0x9fc6de, skyFar: 0x7aa7c4, accent: 0xe08a1e,
    desk: 0x8a5c36, deskDark: 0x603d22, screen: 0x2563eb,
    rug: 0xa98257, rugAlt: 0xb08c62, labelInk: '#5b5346',
    feature: 'workbench',
  },
  it_services: {
    floor: 0xcdb391, floorAlt: 0xc2a784, floorSeam: 0x9c8260,
    wall: 0xd5d8dd, wallDark: 0xb4b8bf, frame: 0x6b7683,
    sky: 0xa6cade, skyFar: 0x80acc6, accent: 0x1f8fc4,
    desk: 0x6f7786, deskDark: 0x4e5564, screen: 0x0ea5e9,
    rug: 0x9aa7b4, rugAlt: 0xb9bcc0, labelInk: '#4f5864',
    feature: 'rack',
  },
  retail: {
    floor: 0xdcc39c, floorAlt: 0xd2b78e, floorSeam: 0xa8906a,
    wall: 0xe4ded2, wallDark: 0xc4bcad, frame: 0x76806a,
    sky: 0xa9cfe0, skyFar: 0x83b0c8, accent: 0x18a16f,
    desk: 0x9a6c45, deskDark: 0x6f4d30, screen: 0x10b981,
    rug: 0xbda07b, rugAlt: 0xc9ae8b, labelInk: '#5c5446',
    feature: 'shelving',
  },
  food: {
    floor: 0xc08057, floorAlt: 0xb4744a, floorSeam: 0x8a5634,
    wall: 0xe5d9c9, wallDark: 0xc5b8a5, frame: 0x7d6a56,
    sky: 0xb0cee0, skyFar: 0x8aadc6, accent: 0xe2672a,
    desk: 0x8a5c36, deskDark: 0x603d22, screen: 0xf97316,
    rug: 0xa9774f, rugAlt: 0xb4845c, labelInk: '#5e4b3a',
    feature: 'prep',
  },
  construction: {
    floor: 0xb7b2a8, floorAlt: 0xaca79c, floorSeam: 0x8b867c,
    wall: 0xd2cfc8, wallDark: 0xb0ada5, frame: 0x6e7279,
    sky: 0xa3c4d8, skyFar: 0x7ea3bd, accent: 0xd9a21b,
    desk: 0x7d6a50, deskDark: 0x594a37, screen: 0xeab308,
    rug: 0x9e998e, rugAlt: 0xaaa69b, labelInk: '#4f4c45',
    feature: 'plans',
  },
  logistics: {
    floor: 0xa8adb5, floorAlt: 0x9ca1a9, floorSeam: 0x7c8189,
    wall: 0xcfd4da, wallDark: 0xadb2b9, frame: 0x68727f,
    sky: 0x9fc7de, skyFar: 0x79a6c3, accent: 0x1b86c4,
    desk: 0x5f6a7c, deskDark: 0x434c5b, screen: 0x0284c7,
    rug: 0x8f959d, rugAlt: 0x9ba1a9, labelInk: '#49505a',
    feature: 'pallets',
  },
  salon: {
    floor: 0xd9b8ae, floorAlt: 0xcfaba0, floorSeam: 0xa6857c,
    wall: 0xe6dae0, wallDark: 0xc5b8bf, frame: 0x7e6c78,
    sky: 0xc2c4e0, skyFar: 0x9b9ec4, accent: 0xd4518c,
    desk: 0x9a6a6a, deskDark: 0x6e4a4a, screen: 0xec4899,
    rug: 0xc29a95, rugAlt: 0xcda9a2, labelInk: '#5f4c52',
    feature: 'mirror',
  },
  professional_services: {
    floor: 0xab8356, floorAlt: 0x9f7749, floorSeam: 0x7a5b35,
    wall: 0xd8d2c4, wallDark: 0xb7b1a2, frame: 0x6d6657,
    sky: 0x9ec3dc, skyFar: 0x78a2c1, accent: 0xb08a1e,
    desk: 0x7a5232, deskDark: 0x563921, screen: 0xca8a04,
    rug: 0x96724a, rugAlt: 0xa37f55, labelInk: '#564e40',
    feature: 'library',
  },
  general: {
    floor: 0xc6ab85, floorAlt: 0xbb9f77, floorSeam: 0x957d59,
    wall: 0xd8d6d0, wallDark: 0xb6b4ad, frame: 0x6f757c,
    sky: 0xa4c8dd, skyFar: 0x7ea7c3, accent: 0x5b7490,
    desk: 0x7f6648, deskDark: 0x5a4833, screen: 0x64748b,
    rug: 0xae9471, rugAlt: 0xb9a07e, labelInk: '#55514a',
    feature: 'library',
  },
};

// A clinic reads wrong in anybody else's colours: pale floor, cool light,
// nothing wooden. The one trade distinct enough to be worth its own room.
FLOOR_THEMES.clinic = {
  floor: 0xdfe6e9, floorAlt: 0xd4dde1, floorSeam: 0xa9b6bc,
  wall: 0xeef2f4, wallDark: 0xcdd6da, frame: 0x8e9ba3,
  sky: 0xbcd9e8, skyFar: 0x96bdd4, accent: 0x0ea5a5,
  desk: 0xe8edef, deskDark: 0xc3ccd1, screen: 0x14b8a6,
  rug: 0xcfdadf, rugAlt: 0xdde5e9, labelInk: '#5a6b72',
  feature: 'shelving',
};

// The rest of the trades borrow the room that fits them closest. Every line
// in `business-lines.js` has to land on a floor — fall through to `general`
// and a dental clinic gets a plain office with nothing in it that says what
// the business does.
Object.assign(FLOOR_THEMES, {
  hardware: FLOOR_THEMES.construction,
  manufacturing: FLOOR_THEMES.construction,
  repair: FLOOR_THEMES.electrical,
  automotive: FLOOR_THEMES.electrical,
  water: FLOOR_THEMES.food,
  agriculture: FLOOR_THEMES.food,
  pharmacy: FLOOR_THEMES.retail,
  rental: FLOOR_THEMES.logistics,
  printing: FLOOR_THEMES.it_services,
  photography: FLOOR_THEMES.it_services,
  laundry: FLOOR_THEMES.salon,
  cleaning: FLOOR_THEMES.salon,
  fitness: FLOOR_THEMES.salon,
  pet: FLOOR_THEMES.salon,
  education: FLOOR_THEMES.professional_services,
  real_estate: FLOOR_THEMES.professional_services,
  travel: FLOOR_THEMES.professional_services,
  events: FLOOR_THEMES.professional_services,
  security_services: FLOOR_THEMES.professional_services,
});

// The wall runs along the top; everything below it is floor.
const WALL_H = 118;

// Floorboards. Real planks are a few metres long and laid with staggered
// ends, so they are drawn one board at a time rather than as stripes.
const PLANK_H = 22;
const PLANK_MIN = 120;
const PLANK_MAX = 340;
const DAYLIGHT_BANDS = 22;

/**
 * Blend two packed RGB colours. Used to give every plank, and every lit
 * face, its own shade rather than picking from a palette of three.
 */
function mix(a, b, k) {
  const ar = (a >> 16) & 255; const ag = (a >> 8) & 255; const ab = a & 255;
  const br = (b >> 16) & 255; const bg = (b >> 8) & 255; const bb = b & 255;
  const r = Math.round(ar + (br - ar) * k);
  const gr = Math.round(ag + (bg - ag) * k);
  const bl = Math.round(ab + (bb - ab) * k);
  return (r << 16) | (gr << 8) | bl;
}

/** Lighten or darken toward white or black: `shade(c, 0.2)`, `shade(c, -0.3)`. */
const shade = (c, k) => (k >= 0 ? mix(c, 0xffffff, k) : mix(c, 0x000000, -k));

const STATUS_STYLE = {
  IDLE: { ring: 0x64748b, label: '', text: '#94a3b8' },
  WORKING: { ring: 0x22d3ee, label: 'Working', text: '#67e8f9' },
  AWAITING_APPROVAL: { ring: 0xfbbf24, label: 'Needs you', text: '#fcd34d' },
  PAUSED: { ring: 0xef4444, label: 'Paused', text: '#fca5a5' },
};

const WALK_SPEED = 54;          // px per second
const ARRIVE_RADIUS = 3;
const WAYPOINT_RADIUS = 9;      // mid-route corners: near enough is arrived
// A two-line nameplate is about this big. Two figures closer than this have
// plates that sit on top of each other, so this is the room separate() keeps.
const PLATE_W = 96;
// The height two plates need to clear each other, which is the two lines of
// text and no more. Kept tight on purpose: it is the cheap way out of a
// crossing. Two people meeting head-on in an aisle are a long way apart in x
// and barely any in y, so stepping around each other costs twenty pixels
// where backing off costs a hundred — and under a capped nudge, twenty is a
// gap they can open before their names have covered each other.
const PLATE_H = 26;
// A shove is a nudge, never a shunt: capped below walking pace so being
// jostled can never cancel out the step somebody is taking.
const NUDGE_SPEED = 46;         // px per second

// The gaps between desk blocks. Anyone crossing the room walks an aisle
// instead of straight over someone's desk.
// The lanes people walk down, between the desk blocks rather than over
// them. One above the front row, one between the two rows, one below.
const DESIGN_ROWS = [245, 450, 655];
const DESIGN_COLS = [230, 442, 654, 866];

// Floor and the fixed fit-out are flat layers. Desks and people share one
// band and are sorted within it by how far down the screen they stand, so a
// person walking behind a desk goes behind its monitor and one walking in
// front passes in front of it. Without that the figures read as stickers on
// a picture of an office, which is the single thing that most gives a
// top-down scene away.
const DEPTH = { floor: 0, furniture: 1, scene: 5, labels: 12 };
const DEPTH_SPAN = 20000;
/** Sort key within the scene band: further down the screen is nearer. */
const sortAt = (y) => DEPTH.scene + Phaser.Math.Clamp(y, 0, DEPTH_SPAN) / DEPTH_SPAN;

/** A stable number per business, so a floor looks the same every time. */
function seedOf(text) {
  let n = 0;
  for (const ch of String(text ?? '')) n = (n * 31 + ch.charCodeAt(0)) % 100000;
  return n;
}

const rand = (min, max) => min + Math.random() * (max - min);
const nearest = (values, v) =>
  values.reduce((best, c) => (Math.abs(c - v) < Math.abs(best - v) ? c : best), values[0]);

class OfficeScene extends Phaser.Scene {
  constructor() {
    super('office');
    this.people = new Map();   // agent id -> person
    this.serverLights = [];    // the cabinet's LEDs, stepped from the floor
    this.pending = [];         // agents handed over before create() ran
    this.onSelect = null;
    this.spots = [];           // claimable places to stand or sit
    this.theme = FLOOR_THEMES.general;
    this.seed = 0;
    this.floorKey = null;
    this.W = DESIGN_W;
    this.H = DESIGN_H;
    this.narrow = false;
    this.rows = 0;
    this.cols = 0;
    // The designed floor until something measures the box and says otherwise.
    // Set here rather than on first resize, because routeTo() reads them the
    // moment the first person is placed.
    this.aisles();
  }

  /**
   * Fit the room to the screen it is on.
   *
   * A wide screen gets the floor exactly as it was drawn — the desk
   * coordinates come from `agent_roster()` and are used as given. A phone
   * gets the same room rebuilt two desks across: the lounge and the pantry
   * stack instead of sitting side by side, the desks run down the page, and
   * the aisles move with them. Returns true when anything actually changed,
   * so a resize that lands in the same shape redraws nothing.
   */
  resizeTo(hostWidth, deskCount) {
    const narrow = hostWidth > 0 && hostWidth < NARROW_AT;
    const count = Math.max(1, deskCount || this.people.size || 10);
    const w = narrow ? Math.max(300, Math.round(hostWidth)) : DESIGN_W;
    const cols = narrow ? 2 : 0;
    const rows = narrow ? Math.ceil(count / cols) : 0;
    // On a phone the two rooms stack, so the band above the desks is twice
    // as deep before the first desk row starts.
    const deskTop = narrow ? WALL_H + 8 + 150 + 8 + 150 + 26 : 0;
    const h = narrow ? deskTop + rows * NARROW_CELL_H + 30 : DESIGN_H;
    if (w === this.W && h === this.H && narrow === this.narrow
        && rows === this.rows) return false;

    this.W = w;
    this.H = h;
    this.narrow = narrow;
    this.cols = cols;
    this.rows = rows;
    this.deskTop = deskTop;
    this.cellW = narrow ? w / cols : 0;
    this.aisles();
    return true;
  }

  /** Where people walk between the desk blocks, for whichever layout is up. */
  aisles() {
    if (!this.narrow) {
      this.aisleRows = DESIGN_ROWS;
      this.aisleCols = DESIGN_COLS;
      return;
    }
    this.aisleRows = [this.deskTop - 18];
    for (let r = 0; r < this.rows; r += 1) {
      this.aisleRows.push(this.deskTop + r * NARROW_CELL_H + NARROW_CELL_H - 34);
    }
    this.aisleCols = [this.cellW];
  }

  /**
   * Where this desk stands. On a wide floor that is what the roster says; on
   * a phone the roster's order is kept but the grid is two wide, so the same
   * ten departments come down the page in the same sequence.
   */
  deskAt(agent, index) {
    if (!this.narrow) return { x: agent.desk_x ?? 120, y: agent.desk_y ?? 330 };
    return {
      x: (index % this.cols) * this.cellW + this.cellW / 2,
      y: this.deskTop + Math.floor(index / this.cols) * NARROW_CELL_H + 54,
    };
  }

  create() {
    this.reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.room = this.add.container(0, 0);
    this.drawRoom();
    this.ready = true;
    if (this.pending.length) this.syncAgents(this.pending);
    this.pending = [];
  }

  /**
   * Which office this is. Changing floors tears the room down and builds the
   * other one — the people are re-synced right after, so nobody is left
   * standing on furniture that no longer exists.
   */
  setFloor(floor) {
    const key = `${floor?.id ?? 'none'}:${floor?.business_type ?? 'general'}`;
    if (key === this.floorKey) return;
    this.floorKey = key;
    this.theme = FLOOR_THEMES[floor?.business_type] ?? FLOOR_THEMES.general;
    this.seed = seedOf(floor?.id ?? floor?.business_type ?? 'office');
    this.floorName = floor?.name ?? 'VIRTUAL OFFICE';
    if (!this.ready) return;
    this.drawRoom();
    // Every spot the old room owned is gone, so anyone holding one is sent
    // back to their desk and picks a new place from the new room.
    for (const person of this.people.values()) {
      person.claim = null;
      this.applyStatus(person, person.data);
    }
  }

  /** Build (or rebuild) the room, leaving the people alone. */
  drawRoom() {
    for (const child of this.room.list.slice()) child.destroy();
    this.spots = [];
    // The lights belong to the room that was just destroyed. Dropping them
    // here rather than trusting drawServer to replace them keeps update()
    // from reaching into objects Phaser has already torn down.
    this.serverLights = [];
    this.building = [];
    this.drawFloor();
    for (const object of this.building) this.room.add(object);
    this.building = null;
  }

  /** Every room object goes through here so a rebuild can clear it. */
  keep(object) {
    if (this.building) this.building.push(object);
    return object;
  }

  // ------------------------------------------------------------ the room
  //
  // Drawn as a room seen from a little above rather than a flat plan: every
  // solid thing gets a top face, a darker front face below it and a soft
  // shadow, with the light coming from the windows along the top. It is not a
  // 3D engine — the people still walk a flat grid — but it reads as a place.
  //
  // What the room is made of comes from the business's line of work, so a
  // retail floor and an electrical contractor's floor are not the same office
  // with different names on the desks. `theme` is picked in setFloor().

  drawFloor() {
    const t = this.theme;
    const g = this.keep(this.add.graphics()).setDepth(DEPTH.floor);

    // ---------------------------------------------------------- the boards
    //
    // A real floor is not a striped fill. Each plank is its own length and
    // its own shade — timber varies board to board — and the butt joints are
    // staggered, which is the single thing that most makes boards read as
    // laid rather than printed. Everything is driven off `noise()`, so the
    // same floor comes back identically on a redraw.
    g.fillStyle(t.floor, 1).fillRect(0, 0, this.W, this.H);

    for (let row = 0, y = WALL_H; y < this.H; row += 1, y += PLANK_H) {
      // Where this row's joints fall. Offsetting each row by a different
      // amount is what stops the ends lining up into a visible grid.
      let x = -Math.floor(this.noise(row * 7.3) * PLANK_MAX);
      while (x < this.W) {
        const n = this.noise(row * 31.7 + x * 0.013);
        const len = PLANK_MIN + Math.floor(n * (PLANK_MAX - PLANK_MIN));
        const w = Math.min(len, this.W - x);

        // Board colour: a blend between the two floor tones, so no two
        // neighbours are quite the same and none is a pure swatch.
        g.fillStyle(mix(t.floor, t.floorAlt, 0.15 + n * 0.7), 1);
        g.fillRect(Math.max(0, x), y, w - (x < 0 ? -x : 0), PLANK_H);

        // Grain: a couple of hairlines along the board, and the chamfer at
        // its edges — light along the top, shadow along the bottom.
        const grain = this.noise(x * 0.37 + row);
        g.fillStyle(t.floorSeam, 0.10 + grain * 0.1);
        g.fillRect(Math.max(0, x) + 4, y + 4 + Math.floor(grain * 9), w - 10, 1);
        if (grain > 0.55) g.fillRect(Math.max(0, x) + 9, y + 13, w - 20, 1);
        g.fillStyle(0xffffff, 0.05).fillRect(Math.max(0, x), y, w, 1);
        g.fillStyle(t.floorSeam, 0.55).fillRect(Math.max(0, x), y + PLANK_H - 1, w, 1);
        // The butt joint at the end of the board.
        if (x > 0) g.fillStyle(t.floorSeam, 0.6).fillRect(x, y, 1, PLANK_H);
        x += len;
      }
    }

    // -------------------------------------------------------- the daylight
    //
    // One light source, the glazing along the top, and everything in the
    // room is lit and shadowed from it. The floor nearest the glass is
    // brightest and it falls away with distance — the inverse square is
    // overkill here, but the curve matters: a linear ramp reads as a
    // gradient, a curved one reads as light.
    for (let i = 0; i < DAYLIGHT_BANDS; i += 1) {
      const k = i / DAYLIGHT_BANDS;
      g.fillStyle(0xfff4dc, 0.14 * (1 - k) ** 2.2)
        .fillRect(0, WALL_H + i * 10, this.W, 10);
    }
    // The glazing is two runs with a pier between them, so the light that
    // reaches the floor is two soft pools rather than one even wash. This is
    // what stops the room looking evenly lit from nowhere.
    const sill = WALL_H + 2;
    for (const [cx, cw] of this.glassRuns()) {
      for (let i = 0; i < 11; i += 1) {
        const spread = 1 + i * 0.11;
        g.fillStyle(0xfff6e2, 0.055 * (1 - i / 11) ** 1.7)
          .fillRect(cx - (cw * spread) / 2, sill + i * 13, cw * spread, 13);
      }
    }
    // Contact shadow where the wall meets the floor: dark and tight at the
    // skirting, gone within a few centimetres. A flat band reads as paint.
    for (let i = 0; i < 9; i += 1) {
      g.fillStyle(0x1c1208, 0.17 * (1 - i / 9) ** 1.4)
        .fillRect(0, WALL_H + i * 2, this.W, 2);
    }

    // ---------------------------------------------------- ceiling lights
    // Daylight only reaches so far. Past that a real office is lit by the
    // fittings overhead, and the giveaway that a room is lit by nothing is
    // that the far end is as bright as the near one. Pools, not a wash.
    for (const [lx, ly] of this.ceilingLights()) {
      for (let i = 7; i >= 0; i -= 1) {
        g.fillStyle(0xfff3d6, 0.016 + i * 0.002)
          .fillEllipse(lx, ly, 150 + i * 46, 74 + i * 24);
      }
    }

    this.drawWalls(g, t);
    if (this.narrow) {
      // A phone cannot hold a lounge and a pantry side by side — a 170px
      // lounge has nowhere to put a sofa — so they stack full width, and
      // everything that lived in the middle of the wide floor moves into
      // the aisles between the desk rows.
      this.drawLounge(14, WALL_H + 8, this.W - 28, 150);
      this.drawPantry(14, WALL_H + 166, this.W - 28, 150);
      this.drawNarrowProps(t);
    } else {
      this.drawLounge(40, WALL_H + 8, 430, 150);
      this.drawPantry(this.W - 420, WALL_H + 8, 380, 150);
      this.drawMeetingTable(this.W / 2, 452);
      this.drawFeature(t, 70, 452);
      this.drawGreenery(t);
      // Against the right-hand wall, between the two desk rows and beside
      // the water point — which is what this corner of a real small office
      // looks like. Drawn after the greenery so nothing is planted over it.
      this.drawServer(this.W - 44, 474);
    }
  }

  /**
   * Where the fittings hang. Spaced down the room between the desk rows, so
   * the pools fall in the aisles rather than on the desks — which is where
   * a sparky would actually put them.
   */
  ceilingLights() {
    const out = [];
    const rows = this.narrow ? this.aisleRows ?? [] : [360, 560, 700];
    const cols = this.narrow ? [this.W / 2] : [this.W * 0.22, this.W * 0.5, this.W * 0.78];
    for (const ly of rows) for (const lx of cols) out.push([lx, ly]);
    return out;
  }

  /**
   * Where the glass actually is, as [centre, width] pairs. The daylight on
   * the floor is cast from these, so the pools line up with the windows
   * instead of being a guess — and a narrow floor with one run gets one pool.
   */
  glassRuns() {
    const inset = 28;
    if (this.W < 700) return [[this.W / 2 - 20, this.W - inset * 2 - 90]];
    const run = (this.W - inset * 2 - 150) / 2;
    return [
      [inset + run / 2, run],
      [this.W - inset - run / 2, run],
    ];
  }

  /**
   * The phone floor's furniture. The same pieces, put where there is room for
   * them: the business's own kit and a water point sit in the aisles between
   * desk rows, a meeting table takes the widest gap, and the corner trees go
   * at the bottom where nobody walks.
   */
  drawNarrowProps(t) {
    const g = this.keep(this.add.graphics()).setDepth(DEPTH.furniture);
    // Aisle rows, minus the one above the first desk row (that is the way in).
    const lanes = this.aisleRows.slice(1, -1);
    const mid = Math.floor(lanes.length / 2);

    if (lanes[0] !== undefined) this.drawFeature(t, 74, lanes[0] + 4);
    if (lanes[mid] !== undefined && lanes[mid] !== lanes[0]) {
      this.drawMeetingTable(this.W / 2, lanes[mid] + 6);
    }

    const wy = lanes.at(-1) !== undefined && lanes.at(-1) !== lanes[mid]
      ? lanes.at(-1) + 4 : this.H - 70;
    const wx = this.W - 64;
    this.box(g, wx - 12, wy - 10, 26, 22, 24, 0xe2e8f0, 0xcbd5e1, 3);
    g.fillStyle(t.sky, 0.75).fillRoundedRect(wx - 9, wy - 28, 20, 20, 5);
    this.labelProp(wx, wy + 22, 'water');
    this.spots.push({ x: wx - 52, y: wy + 8, sit: false, takenBy: null });

    // The server stands in the middle of an aisle rather than at its edge:
    // the two desk columns put a chair under each desk, and at the edge of
    // a 360px lane the cabinet comes out underneath one. The middle is the
    // one strip of a phone floor with nothing in it.
    const taken = new Set([lanes[0], lanes[mid], lanes.at(-1)]);
    const free = lanes.find((row) => !taken.has(row));
    this.drawServer(this.W / 2, (free ?? this.H - 86) + 30);

    this.plant(g, 34, this.H - 42, 1.2);
    this.plant(g, this.W - 34, this.H - 42, 1.1, true);
  }

  /**
   * A back wall with a glass curtain wall in it. The glass is where the room
   * gets its light, so everything below is lit from the top.
   */
  drawWalls(g, t) {
    // ---------------------------------------------------------- the wall
    // Painted plaster is not one flat colour: it is darker where it meets
    // the ceiling and brighter where the daylight from the glazing washes
    // across it. A single fill is the thing that makes a wall read as a
    // coloured rectangle rather than a surface.
    g.fillStyle(shade(t.wall, -0.1), 1).fillRect(0, 0, this.W, WALL_H);
    for (let i = 0; i < 10; i += 1) {
      g.fillStyle(0xffffff, 0.04 * (i / 10)).fillRect(0, i * (WALL_H / 10), this.W, WALL_H / 10);
    }
    // Skirting along the bottom, with its own top edge catching the light.
    const skirt = WALL_H - 13;
    g.fillStyle(shade(t.wall, 0.12), 1).fillRect(0, skirt, this.W, 13);
    g.fillStyle(0xffffff, 0.16).fillRect(0, skirt, this.W, 2);
    g.fillStyle(shade(t.wallDark, -0.15), 1).fillRect(0, WALL_H - 3, this.W, 3);

    // -------------------------------------------------------- the glazing
    // A window is a hole, so it is drawn as one: a reveal in shadow, the
    // view through it, the glass over that, then the frame on top.
    const bays = this.W < 760
      ? [[36, Math.max(120, this.W - 170)]]
      : [[64, 400], [this.W - 470, 410]];
    for (const [x, w] of bays) {
      const top = 18;
      const h = WALL_H - 50;

      // The reveal: the thickness of the wall around the opening.
      g.fillStyle(shade(t.wall, -0.3), 1).fillRoundedRect(x - 8, top - 6, w + 16, h + 12, 3);
      g.fillStyle(shade(t.wall, -0.45), 1).fillRect(x - 4, top - 2, w + 8, 4);

      // The view: sky graded from pale at the horizon to deeper overhead,
      // with a skyline sitting on the sill. Flat blue glass is the tell.
      for (let i = 0; i < 16; i += 1) {
        g.fillStyle(mix(t.skyFar, t.sky, i / 15), 1)
          .fillRect(x, top + (i * h) / 16, w, h / 16 + 1);
      }
      // Far-off buildings, the same every redraw because `noise` is seeded.
      const base = top + h;
      for (let bx = x; bx < x + w; ) {
        const n = this.noise(bx * 0.07);
        const bw = 18 + Math.floor(n * 34);
        const bh = 10 + Math.floor(this.noise(bx * 0.11) * 26);
        g.fillStyle(mix(t.skyFar, 0x5b6b7a, 0.45 + n * 0.3), 0.75)
          .fillRect(bx, base - bh, Math.min(bw, x + w - bx), bh);
        bx += bw + 3;
      }
      // Haze at the horizon, which is what puts the skyline at a distance.
      g.fillStyle(0xffffff, 0.3).fillRect(x, base - 16, w, 16);

      // The glass itself: a raking reflection across the pane, brightest at
      // the top where the sky is in it.
      g.fillStyle(0xffffff, 0.14).fillTriangle(x, top, x + w * 0.42, top, x, top + h);
      g.fillStyle(0xffffff, 0.07).fillTriangle(x + w * 0.5, top, x + w * 0.78, top,
        x + w * 0.2, top + h);
      g.fillStyle(0xeaf4ff, 0.12).fillRect(x, top, w, 10);

      // Frame: mullions and a transom, each with a lit edge so the bars sit
      // in front of the glass instead of being painted on it.
      g.fillStyle(t.frame, 1);
      const bar = (bx, by, bw2, bh2) => {
        g.fillStyle(shade(t.frame, -0.25), 1).fillRect(bx, by, bw2, bh2);
        g.fillStyle(shade(t.frame, 0.25), 1).fillRect(bx, by, bw2, 1.5);
      };
      for (let m = 1; m * 100 < w; m += 1) bar(x + m * 100 - 2, top, 4, h);
      bar(x, top + h / 2 - 2, w, 4);
      // The outer frame, and the sill it sits on.
      g.lineStyle(5, t.frame, 1).strokeRoundedRect(x - 2.5, top - 2.5, w + 5, h + 5, 3);
      g.lineStyle(0, 0, 0);
      g.fillStyle(shade(t.frame, 0.3), 1).fillRect(x - 8, top + h + 3, w + 16, 5);
      g.fillStyle(0x000000, 0.18).fillRect(x - 8, top + h + 8, w + 16, 3);
    }

    // A framed picture and a clock on the solid piece between the bays — or
    // on the pier beside the glass when there is only one run of it.
    const pier = bays.at(-1);
    const midX = bays.length > 1
      ? (bays[0][0] + bays[0][1] + bays[1][0]) / 2
      : Math.min(this.W - 46, pier[0] + pier[1] + 66);
    // Hung on the wall, so it casts.
    g.fillStyle(0x000000, 0.18).fillRoundedRect(midX - 31, 30, 68, 46, 3);
    g.fillStyle(shade(t.frame, -0.1), 1).fillRoundedRect(midX - 34, 26, 68, 46, 3);
    g.fillStyle(shade(t.frame, 0.3), 1).fillRect(midX - 34, 26, 68, 1.5);
    g.fillStyle(t.accent, 0.5).fillRect(midX - 29, 31, 58, 36);
    g.fillStyle(0xffffff, 0.12).fillTriangle(midX - 29, 31, midX - 4, 31, midX - 29, 67);
    g.fillStyle(0x000000, 0.16).fillCircle(midX + 1, 94, 13);
    g.fillStyle(shade(t.wallDark, -0.1), 1).fillCircle(midX, 92, 13);
    g.fillStyle(0xf8fafc, 1).fillCircle(midX, 92, 10.5);
    g.fillStyle(0x000000, 0.08).fillCircle(midX, 93.5, 9);
    g.fillStyle(0xffffff, 1).fillCircle(midX, 91.5, 9);
    g.fillStyle(t.wallDark, 1).fillRect(midX - 1, 85, 2, 8).fillRect(midX, 91, 7, 2);
    g.fillStyle(0x334155, 1).fillCircle(midX, 92, 1.5);
  }

  /** Noise with a stable value per coordinate, so a redraw looks the same. */
  noise(n) {
    const v = Math.sin((n + this.seed) * 12.9898) * 43758.5453;
    return v - Math.floor(v);
  }

  /**
   * A round timber top — meeting table, coffee table, the one in the pantry.
   * Grain running across it, a bevelled edge, and the ceiling light sitting
   * in the polish. A single filled ellipse is what makes a table read as a
   * brown hole in the floor.
   */
  timberTop(g, x, y, rw, rh, top, dark) {
    // Thickness, as a second ellipse peeking out below the top.
    g.fillStyle(shade(dark, -0.25), 1).fillEllipse(x, y + 7, rw, rh);
    g.fillStyle(dark, 1).fillEllipse(x, y + 4, rw, rh);
    g.fillStyle(top, 1).fillEllipse(x, y, rw, rh);
    // Grain: arcs across the top, clipped to the ellipse by shrinking them.
    for (let i = 1; i < 7; i += 1) {
      const k = i / 7;
      g.fillStyle(shade(top, -0.07), 0.5 - k * 0.25)
        .fillEllipse(x, y - rh * 0.18 + k * rh * 0.5, rw * (1 - k * 0.14), 2);
    }
    // The bevel: lit along the edge nearest the glazing, dark at the far one.
    g.lineStyle(2, shade(top, 0.22), 0.6).strokeEllipse(x, y - 1, rw - 3, rh - 3);
    g.lineStyle(0, 0, 0);
    // The ceiling light in the polish.
    g.fillStyle(0xffffff, 0.09).fillEllipse(x - rw * 0.16, y - rh * 0.22,
      rw * 0.42, rh * 0.26);
    g.fillStyle(0xffffff, 0.05).fillEllipse(x + rw * 0.2, y + rh * 0.1,
      rw * 0.24, rh * 0.14);
  }

  /** A box with a top face and a front face: the whole 2.5D trick. */
  box(g, x, y, w, d, h, top, front, radius = 3) {
    g.fillStyle(0x000000, 0.2).fillRoundedRect(x + 3, y + d - 2, w, h + 4, radius);
    g.fillStyle(front, 1).fillRoundedRect(x, y + d - h / 2, w, h, radius);
    g.fillStyle(top, 1).fillRoundedRect(x, y, w, d, radius);
  }

  /**
   * A rug. Woven, a shade off the boards rather than a block of colour, with
   * a border and a fringe — otherwise it reads as a hole in the floor.
   */
  rug(g, x, y, w, h, colour, edge) {
    g.fillStyle(0x000000, 0.08).fillRoundedRect(x + 3, y + 3, w, h, 6);
    g.fillStyle(colour, 1).fillRoundedRect(x, y, w, h, 6);
    g.fillStyle(0xffffff, 0.05);
    for (let i = y + 6; i < y + h - 4; i += 7) g.fillRect(x + 4, i, w - 8, 2);
    g.lineStyle(2, edge, 0.45).strokeRoundedRect(x + 7, y + 7, w - 14, h - 14, 4);
    g.lineStyle(0, 0, 0);
    g.fillStyle(colour, 1);
    for (let i = x + 6; i < x + w - 4; i += 8) {
      g.fillRect(i, y - 3, 3, 3).fillRect(i, y + h, 3, 3);
    }
  }

  /**
   * A plant. Three canopy blobs over a pot, sized to where it stands — the
   * big ones are trees in the corners, the small ones sit on a counter.
   */
  plant(g, x, y, scale = 1, dark = false) {
    const k = scale;
    const leaf = dark ? FINISH.plantDark : FINISH.plant;

    // Shadow: the plant stands on the floor, so it is a tight ellipse under
    // the pot, pushed away from the glazing like everything else.
    g.fillStyle(0x1a1206, 0.16).fillEllipse(x + 2 * k, y + 10 * k, 30 * k, 10 * k);

    // Pot: tapered, with a rim that catches the light and a shaded side.
    g.fillStyle(FINISH.potDark, 1)
      .fillTriangle(x - 10 * k, y - 2 * k, x + 10 * k, y - 2 * k, x + 7 * k, y + 14 * k);
    g.fillStyle(FINISH.potDark, 1)
      .fillTriangle(x - 10 * k, y - 2 * k, x - 7 * k, y + 14 * k, x + 7 * k, y + 14 * k);
    g.fillStyle(FINISH.pot, 1)
      .fillTriangle(x - 10 * k, y - 2 * k, x + 2 * k, y - 2 * k, x - 7 * k, y + 14 * k);
    g.fillStyle(FINISH.pot, 1).fillRoundedRect(x - 11 * k, y - 5 * k, 22 * k, 6 * k, 2 * k);
    g.fillStyle(0xffffff, 0.16).fillRect(x - 10 * k, y - 5 * k, 20 * k, 1.5 * k);
    // Soil, so the stems come out of something.
    g.fillStyle(0x4a3524, 1).fillEllipse(x, y - 3 * k, 17 * k, 4 * k);

    // Foliage: leaves on stems rather than three circles. A leaf is a quad
    // — narrow at the stem, widest past the middle, rounded at the tip —
    // which is what stops it reading as a spike. A small plant gets fewer
    // and rounder ones, or a desk pot turns into a green scribble.
    const small = k < 0.6;
    const leaves = small
      ? [[-9, -9, -0.8, 1.25], [9, -8, 0.8, 1.2], [0, -15, 0, 1.4]]
      : [[-13, -12, -0.9, 1.0], [13, -11, 0.9, 0.95], [-7, -21, -0.35, 1.1],
         [8, -20, 0.4, 1.05], [0, -27, 0, 1.2], [-16, -4, -1.25, 0.8],
         [15, -3, 1.25, 0.78]];

    for (const [lx, ly, tilt, size] of leaves) {
      const ex = x + lx * k;
      const ey = y + ly * k;
      if (!small) {
        g.lineStyle(1.6 * k, FINISH.plantDark, 0.9);
        g.beginPath(); g.moveTo(x, y - 4 * k); g.lineTo(ex, ey); g.strokePath();
        g.lineStyle(0, 0, 0);
      }
      // Along the leaf, and across it.
      const len = 11 * k * size;
      const wide = 4.6 * k * size;
      const ax = Math.cos(tilt - Math.PI / 2);
      const ay = Math.sin(tilt - Math.PI / 2);
      const px = Math.cos(tilt);
      const py = Math.sin(tilt);
      const tipX = ex + ax * len;
      const tipY = ey + ay * len;
      // Widest point is past halfway toward the tip, which is what makes a
      // leaf rather than a diamond.
      const midX = ex + ax * len * 0.55;
      const midY = ey + ay * len * 0.55;
      g.fillStyle(FINISH.plantDark, 1).fillTriangle(
        ex, ey, midX + px * wide, midY + py * wide, tipX, tipY);
      g.fillStyle(leaf, 1).fillTriangle(
        ex, ey, midX - px * wide, midY - py * wide, tipX, tipY);
      // The midrib, which reads as the fold down the middle.
      g.lineStyle(1 * k, FINISH.plantDark, 0.55);
      g.beginPath(); g.moveTo(ex, ey); g.lineTo(tipX, tipY); g.strokePath();
      g.lineStyle(0, 0, 0);
    }
    // Light from the glazing catching the top of the canopy.
    g.fillStyle(0xffffff, 0.1).fillEllipse(x - 2 * k, y - 26 * k, 16 * k, 6 * k);
  }


  /**
   * The lounge: a sofa and an armchair round a low table on a rug, with a
   * sideboard and a screen on the wall behind. Where people go when there is
   * nothing on.
   *
   * Drawn back to front — rug, table, armchair, then the sofa nearest the
   * viewer — because this is one graphics object and later is on top.
   */
  drawLounge(x, y, w, h) {
    const t = this.theme;
    const g = this.keep(this.add.graphics()).setDepth(DEPTH.furniture);
    this.zoneLabel(x + w - 62, y + 2, 'LOUNGE');

    // Sideboard along the wall, with a screen over it.
    this.box(g, x + 10, y - 4, 132, 20, 13, FINISH.walnut, FINISH.walnutDark, 3);
    g.fillStyle(0x1f2937, 1).fillRoundedRect(x + 36, y - 28, 84, 22, 2);
    g.fillStyle(t.accent, 0.35).fillRoundedRect(x + 40, y - 24, 76, 14, 2);
    g.fillStyle(FINISH.brass, 0.85).fillCircle(x + 22, y, 4);
    g.fillStyle(0xf1f5f9, 0.8).fillRoundedRect(x + 128, y - 6, 10, 14, 2);

    this.rug(g, x + 22, y + 28, 272, 108, t.rug, t.accent);

    // Coffee table, with something on it.
    const tx = x + 142;
    const ty = y + 70;
    g.fillStyle(0x1a1206, 0.16).fillEllipse(tx + 3, ty + 9, 78, 28);
    this.timberTop(g, tx, ty, 72, 26, FINISH.walnut, FINISH.walnutDark);
    g.fillStyle(0xf1f5f9, 0.85).fillRoundedRect(tx - 24, ty - 6, 18, 11, 2);
    g.fillStyle(t.accent, 0.85).fillCircle(tx + 16, ty, 5);

    // Armchair at the end of the rug, turned toward the table.
    const ax = x + 232;
    const ay = y + 44;
    g.fillStyle(0x000000, 0.14).fillRoundedRect(ax + 3, ay + 30, 48, 20, 8);
    g.fillStyle(FINISH.sofaDark, 1).fillRoundedRect(ax, ay, 48, 22, 7);
    g.fillStyle(FINISH.sofa, 1).fillRoundedRect(ax + 3, ay + 4, 42, 14, 6);
    g.fillStyle(0xffffff, 0.12).fillRect(ax + 6, ay + 4, 36, 2);
    g.fillStyle(FINISH.sofaDark, 1)
      .fillRoundedRect(ax, ay + 16, 13, 34, 6)
      .fillRoundedRect(ax + 35, ay + 16, 13, 34, 6);
    g.fillStyle(FINISH.sofaLight, 1).fillRoundedRect(ax + 15, ay + 20, 18, 28, 5);
    g.fillStyle(FINISH.sofaDark, 0.35).fillRect(ax + 17, ay + 33, 14, 1.5);

    // The sofa, nearest the viewer: a back, two arms and cushions between
    // them. A slab with a front face reads as a counter, not a seat.
    const sx = x + 34;
    const sy = y + 92;
    const sw = 184;
    g.fillStyle(0x000000, 0.16).fillRoundedRect(sx + 4, sy + 34, sw, 22, 8);
    g.fillStyle(FINISH.sofaDark, 1).fillRoundedRect(sx, sy, sw, 24, 7);
    g.fillStyle(FINISH.sofa, 1).fillRoundedRect(sx + 3, sy + 4, sw - 6, 15, 6);
    // The back's top edge catches the light from the glazing, and the
    // cushions are divided — one long pad reads as a bench.
    g.fillStyle(0xffffff, 0.12).fillRect(sx + 6, sy + 4, sw - 12, 2);
    g.fillStyle(FINISH.sofaDark, 0.5);
    for (let i = 1; i < 3; i += 1) g.fillRect(sx + (sw / 3) * i, sy + 6, 1.5, 12);
    g.fillStyle(FINISH.sofaDark, 1)
      .fillRoundedRect(sx, sy + 18, 15, 36, 7)
      .fillRoundedRect(sx + sw - 15, sy + 18, 15, 36, 7);
    for (let i = 0; i < 3; i += 1) {
      g.fillStyle(FINISH.sofaLight, 1)
        .fillRoundedRect(sx + 18 + i * 50, sy + 22, 46, 28, 6);
    }
    g.fillStyle(t.accent, 0.6).fillRoundedRect(sx + 22, sy + 26, 20, 20, 5);
    g.fillStyle(t.accent, 0.35).fillRoundedRect(sx + 122, sy + 26, 20, 20, 5);

    this.plant(g, x + w - 34, y + h - 18, 1.15);
    this.plant(g, x + 304, y + 44, 0.75, true);

    this.spots.push(
      { x: sx + 40, y: sy + 36, sit: true, takenBy: null },
      { x: sx + 90, y: sy + 36, sit: true, takenBy: null },
      { x: sx + 140, y: sy + 36, sit: true, takenBy: null },
      { x: ax + 24, y: ay + 34, sit: true, takenBy: null },
      { x: x + w - 72, y: y + h - 14, sit: false, takenBy: null },
    );
  }

  /**
   * The pantry: a run of counter with an espresso machine and a sink, a tall
   * fridge, and a high table with stools.
   */
  drawPantry(x, y, w, h) {
    const t = this.theme;
    const g = this.keep(this.add.graphics()).setDepth(DEPTH.furniture);
    this.zoneLabel(x + 12, y + 4, 'PANTRY');

    // Upper cabinets, then the counter under them.
    this.box(g, x + 10, y - 6, w - 130, 22, 14, FINISH.cabinet, FINISH.cabinetDark, 3);
    // Splashback behind the run, then the worktop, then the cupboards under
    // it. A single white slab is a kitchen only in a diagram.
    const runW = w - 130;
    g.fillStyle(shade(FINISH.counterDark, 0.25), 1).fillRect(x + 10, y + 18, runW, 10);
    g.fillStyle(0xffffff, 0.14).fillRect(x + 10, y + 18, runW, 2);
    this.box(g, x + 10, y + 26, runW, 30, 18, FINISH.counter, FINISH.counterDark, 3);
    // The worktop's front edge, bright where the daylight reaches it.
    g.fillStyle(FINISH.counterEdge, 1).fillRect(x + 10, y + 26, runW, 3);
    g.fillStyle(0xffffff, 0.5).fillRect(x + 10, y + 54, runW, 2);
    // Cupboard doors below, with handles — the rhythm is what reads as units.
    for (let d = 0; d < Math.floor(runW / 56); d += 1) {
      const dx = x + 16 + d * 56;
      g.fillStyle(shade(FINISH.counterDark, -0.1), 0.6)
        .fillRect(dx, y + 58, 50, 12);
      g.fillStyle(0xffffff, 0.1).fillRect(dx, y + 58, 50, 1);
      g.fillStyle(0x94a3b8, 0.9).fillRect(dx + 16, y + 62, 18, 2);
    }

    // Espresso machine, a kettle, the sink and its tap.
    this.box(g, x + 26, y + 10, 34, 18, 14, 0x1f2937, 0x111827, 3);
    g.fillStyle(t.accent, 0.8).fillRect(x + 32, y + 15, 22, 3);
    g.fillStyle(0x94a3b8, 1).fillRect(x + 41, y + 28, 4, 7);
    this.box(g, x + 72, y + 14, 18, 14, 12, 0xcbd5e1, 0x94a3b8, 3);
    g.fillStyle(FINISH.counterDark, 1).fillRoundedRect(x + 110, y + 30, 40, 20, 4);
    g.fillStyle(FINISH.brass, 1).fillRect(x + 128, y + 18, 3, 14).fillRect(x + 128, y + 18, 13, 3);
    this.plant(g, x + 172, y + 30, 0.55);

    // Tall fridge at the end of the run.
    this.box(g, x + w - 104, y - 4, 44, 76, 20, 0xe2e8f0, 0xcbd5e1, 4);
    g.fillStyle(0xcbd5e1, 1).fillRect(x + w - 104, y + 30, 44, 2);
    g.fillStyle(0x94a3b8, 1).fillRoundedRect(x + w - 70, y + 10, 4, 14, 2);

    // High table with stools, which is where people actually eat.
    const tx = x + 70;
    const ty = y + 92;
    g.fillStyle(0x1a1206, 0.18).fillEllipse(tx + 3, ty + 12, 110, 36);
    this.timberTop(g, tx, ty + 2, 104, 34, FINISH.walnut, FINISH.walnutDark);
    for (const dx of [-62, 62]) {
      g.fillStyle(0x000000, 0.18).fillEllipse(tx + dx + 2, ty + 6, 26, 12);
      g.fillStyle(FINISH.leatherDark, 1).fillEllipse(tx + dx, ty + 4, 26, 12);
      g.fillStyle(FINISH.leather, 1).fillEllipse(tx + dx, ty, 26, 12);
    }
    // A fruit bowl, because an empty table looks abandoned.
    g.fillStyle(FINISH.brass, 0.85).fillEllipse(tx, ty, 24, 10);
    g.fillStyle(0xef7d55, 1).fillCircle(tx - 5, ty - 3, 4);
    g.fillStyle(0x9ad636, 1).fillCircle(tx + 4, ty - 2, 4);

    this.plant(g, x + w - 26, y + h - 20, 1.05);

    this.spots.push(
      { x: tx - 62, y: ty + 2, sit: true, takenBy: null },
      { x: tx + 62, y: ty + 2, sit: true, takenBy: null },
      { x: x + 40, y: y + 62, sit: false, takenBy: null },
      { x: x + 150, y: y + 62, sit: false, takenBy: null },
    );
  }

  /** The meeting table in the middle of the floor, with chairs round it. */
  drawMeetingTable(x, y) {
    const t = this.theme;
    const g = this.keep(this.add.graphics()).setDepth(DEPTH.furniture);

    this.rug(g, x - 150, y - 56, 300, 112, t.rugAlt, t.accent);

    // Chairs first, so the table sits over them.
    for (const [dx, dy] of [[-76, -34], [0, -38], [76, -34], [-76, 34], [0, 38], [76, 34]]) {
      g.fillStyle(0x000000, 0.18).fillEllipse(x + dx + 2, y + dy + 4, 28, 13);
      g.fillStyle(FINISH.chairDark, 1).fillEllipse(x + dx, y + dy + 2, 28, 13);
      g.fillStyle(FINISH.chair, 1).fillEllipse(x + dx, y + dy - 1, 28, 13);
      g.fillStyle(FINISH.chairDark, 1)
        .fillRoundedRect(x + dx - 12, y + dy + (dy < 0 ? -12 : 4), 24, 9, 3);
    }

    // Pedestal, under the top: a table standing on nothing is the giveaway.
    g.fillStyle(0x1a1206, 0.16).fillEllipse(x + 4, y + 30, 92, 28);
    g.fillStyle(shade(FINISH.walnutDark, -0.3), 1).fillEllipse(x, y + 26, 78, 22);
    g.fillStyle(shade(FINISH.walnutDark, -0.15), 1).fillRect(x - 15, y, 30, 26);
    for (let i = 5; i >= 0; i -= 1) {
      g.fillStyle(0x1a1206, 0.05 - i * 0.005)
        .fillEllipse(x + 4 + i, y + 16 + i * 2, 220 + i * 10, 80 + i * 5);
    }
    this.timberTop(g, x, y, 208, 74, FINISH.walnut, FINISH.walnutDark);

    // What is on it: a laptop, papers, a carafe.
    g.fillStyle(0x1f2937, 1).fillRoundedRect(x - 56, y - 12, 34, 20, 2);
    g.fillStyle(t.accent, 0.3).fillRoundedRect(x - 53, y - 9, 28, 13, 2);
    g.fillStyle(0xf1f5f9, 0.85).fillRoundedRect(x + 10, y - 6, 26, 16, 2);
    g.fillStyle(0x94a3b8, 1).fillRoundedRect(x + 52, y - 10, 12, 20, 3);

    this.labelProp(x, y + 50, 'meeting');
    this.spots.push(
      { x: x - 76, y: y - 34, sit: true, takenBy: null },
      { x: x + 76, y: y - 34, sit: true, takenBy: null },
      { x: x - 76, y: y + 34, sit: true, takenBy: null },
      { x: x + 76, y: y + 34, sit: true, takenBy: null },
    );
  }

  /**
   * The one piece of kit that says what this business actually does. Same
   * ten desks everywhere; this is what makes a salon's floor not an IT
   * shop's.
   */
  drawFeature(t, x, y) {
    const g = this.keep(this.add.graphics()).setDepth(DEPTH.furniture);

    if (t.feature === 'workbench') {
      // A bench with a pegboard of tools over it.
      this.box(g, x - 44, y - 34, 106, 26, 14, FINISH.walnut, FINISH.walnutDark, 3);
      g.fillStyle(0x3f4a5c, 1).fillRoundedRect(x - 42, y - 66, 102, 30, 3);
      g.fillStyle(0x2c3545, 0.5);
      for (let i = 0; i < 10; i += 1) g.fillCircle(x - 36 + i * 11, y - 60, 1.4);
      for (let i = 0; i < 5; i += 1) {
        g.fillStyle(i % 2 ? t.accent : 0xb9c0cb, 0.9)
          .fillRoundedRect(x - 36 + i * 21, y - 58, 5, 18, 2);
      }
      g.fillStyle(0x64748b, 1).fillRoundedRect(x - 28, y - 30, 24, 9, 2);
      g.fillStyle(t.accent, 0.9).fillRoundedRect(x + 4, y - 28, 18, 6, 2);
      this.labelProp(x + 8, y + 6, 'workbench');
    } else if (t.feature === 'rack') {
      // A short server rack with its lights on.
      this.box(g, x - 34, y - 56, 78, 34, 42, 0x1f2937, 0x111827, 3);
      for (let i = 0; i < 5; i += 1) {
        g.fillStyle(0x0f172a, 1).fillRoundedRect(x - 28, y - 50 + i * 7, 66, 5, 1);
        g.fillStyle(i % 2 ? 0x34d399 : t.accent, 0.9).fillCircle(x + 32, y - 48 + i * 7, 1.8);
      }
      this.labelProp(x + 5, y + 2, 'rack');
    } else if (t.feature === 'shelving') {
      // Stock shelving with boxes on it.
      this.box(g, x - 50, y - 54, 120, 32, 30, FINISH.cabinet, FINISH.cabinetDark, 2);
      for (let r = 0; r < 2; r += 1) {
        for (let i = 0; i < 4; i += 1) {
          g.fillStyle(i % 2 ? FINISH.walnut : t.accent, 0.75)
            .fillRoundedRect(x - 44 + i * 29, y - 50 + r * 15, 24, 11, 2);
        }
      }
      this.labelProp(x + 10, y + 2, 'stock');
    } else if (t.feature === 'prep') {
      // A stainless prep counter with a hob.
      this.box(g, x - 48, y - 44, 116, 30, 16, 0xcbd5e1, 0x94a3b8, 3);
      g.fillStyle(0x334155, 1).fillRoundedRect(x - 40, y - 40, 40, 22, 3);
      for (const [dx, dy] of [[-32, -34], [-12, -34], [-32, -26], [-12, -26]]) {
        g.fillStyle(t.accent, 0.8).fillCircle(x + dx, y + dy, 4);
      }
      g.fillStyle(0x94a3b8, 1).fillRoundedRect(x + 12, y - 38, 34, 18, 3);
      this.labelProp(x + 10, y + 2, 'prep');
    } else if (t.feature === 'plans') {
      // A plan table with rolled drawings beside it.
      this.box(g, x - 50, y - 46, 118, 34, 14, FINISH.walnut, FINISH.walnutDark, 2);
      g.fillStyle(0xe2e8f0, 0.9).fillRoundedRect(x - 42, y - 42, 70, 26, 2);
      g.lineStyle(1, 0x64748b, 0.8);
      g.strokeRect(x - 36, y - 37, 30, 16).strokeRect(x - 2, y - 37, 22, 16);
      g.lineStyle(0, 0, 0);
      for (let i = 0; i < 3; i += 1) {
        g.fillStyle(0xcbd5e1, 1).fillRoundedRect(x + 40 + i * 9, y - 42, 7, 28, 3);
      }
      this.labelProp(x + 10, y + 2, 'plans');
    } else if (t.feature === 'pallets') {
      // Stacked pallets and a trolley.
      for (let i = 0; i < 3; i += 1) {
        this.box(g, x - 40 + i * 4, y - 30 - i * 10, 74, 22, 10,
          FINISH.walnut, FINISH.walnutDark, 2);
      }
      g.fillStyle(t.accent, 0.8).fillRoundedRect(x - 20, y - 56, 32, 14, 2);
      g.fillStyle(0x475569, 1).fillRoundedRect(x + 46, y - 36, 6, 34, 2);
      this.labelProp(x + 10, y + 4, 'pallets');
    } else if (t.feature === 'mirror') {
      // A styling station: mirror, chair, trolley.
      g.fillStyle(FINISH.brass, 1).fillRoundedRect(x - 36, y - 78, 72, 54, 26);
      g.fillStyle(0x334155, 1).fillRoundedRect(x - 32, y - 74, 64, 46, 22);
      g.fillStyle(0xffffff, 0.12).fillRoundedRect(x - 24, y - 68, 22, 34, 11);
      this.box(g, x - 40, y - 24, 80, 24, 14, FINISH.counter, FINISH.counterDark, 3);
      g.fillStyle(t.accent, 0.8).fillCircle(x - 20, y - 16, 4);
      g.fillStyle(0xcbd5e1, 1).fillCircle(x, y - 16, 4);
      this.labelProp(x + 6, y + 6, 'styling');
    } else {
      // A bookcase: the plain, respectable default.
      this.box(g, x - 46, y - 56, 108, 32, 34, FINISH.walnut, FINISH.walnutDark, 2);
      for (let r = 0; r < 2; r += 1) {
        for (let i = 0; i < 9; i += 1) {
          g.fillStyle(i % 3 === 0 ? t.accent : i % 3 === 1 ? 0x94a3b8 : FINISH.leather, 0.8)
            .fillRoundedRect(x - 40 + i * 11, y - 52 + r * 15, 7, 12, 1);
        }
      }
      this.labelProp(x + 8, y + 2, 'library');
    }

    this.spots.push(
      { x: x - 60, y: y + 10, sit: false, takenBy: null },
      { x: x + 70, y: y + 10, sit: false, takenBy: null },
    );
  }

  /** Planters down the middle and trees in the corners. */
  drawGreenery(t) {
    const g = this.keep(this.add.graphics()).setDepth(DEPTH.furniture);

    // A long planter box between the two desk rows, which is also what stops
    // the middle of the room looking like a corridor.
    const px = this.W / 2 - 230;
    this.box(g, px, 436, 70, 22, 12, FINISH.pot, FINISH.potDark, 4);
    this.plant(g, px + 20, 444, 0.6);
    this.plant(g, px + 50, 446, 0.5, true);
    this.box(g, this.W / 2 + 160, 436, 70, 22, 12, FINISH.pot, FINISH.potDark, 4);
    this.plant(g, this.W / 2 + 180, 444, 0.55, true);
    this.plant(g, this.W / 2 + 210, 446, 0.62);

    // Corner trees, bigger than anything on a desk.
    this.plant(g, 46, this.H - 54, 1.5);
    this.plant(g, this.W - 46, this.H - 54, 1.4, true);

    // A water point, because people walk to one.
    const wx = this.W - 120;
    const wy = 452;
    this.box(g, wx - 12, wy - 10, 26, 22, 24, 0xe2e8f0, 0xcbd5e1, 3);
    g.fillStyle(t.sky, 0.75).fillRoundedRect(wx - 9, wy - 28, 20, 20, 5);
    this.labelProp(wx, wy + 22, 'water');
    this.spots.push(
      { x: wx - 46, y: wy + 8, sit: false, takenBy: null },
      { x: wx + 46, y: wy + 8, sit: false, takenBy: null },
    );
  }

  zoneLabel(x, y, text) {
    this.keep(this.add.text(x, y, text, {
      fontFamily: 'ui-monospace, monospace', fontSize: '10px',
      color: this.theme.labelInk, letterSpacing: 2,
    })).setDepth(DEPTH.labels);
  }

  /**
   * The server the whole floor shares: where each desk's memory is kept
   * between jobs, and where it reads from at the start of the next one.
   *
   * Every floor gets one, whatever the trade — unlike `drawFeature`, which
   * is the one piece of kit that says what the business *does*. This says
   * what the office *is*: eleven desks that remember.
   *
   * The lights are not decoration. `this.serverLights` is stepped in
   * update() from how many desks are actually working, so a busy floor has
   * a busy server and an idle one sits almost dark. A light that blinked on
   * a timer would be a lie told sixty times a second.
   */
  drawServer(x, y) {
    const g = this.keep(this.add.graphics()).setDepth(DEPTH.furniture);
    const t = this.theme;

    // The cabinet. `box()` draws the big face first and hangs a short skirt
    // below it, so everything on the machine goes on that face — the racks
    // below used to be laid out past the bottom of it and ended up sitting
    // on the floorboards.
    this.box(g, x - 31, y - 78, 62, 70, 16, 0x273243, 0x151d2a, 4);

    // A vented strip across the head of it.
    g.fillStyle(0x0b111b, 1).fillRoundedRect(x - 26, y - 74, 52, 9, 2);
    for (let i = 0; i < 7; i += 1) {
      g.fillStyle(0x3b4759, 0.85).fillRect(x - 23 + i * 7, y - 72, 3, 5);
    }

    // Four rack units, each with its own row of lights.
    this.serverLights = [];
    for (let u = 0; u < 4; u += 1) {
      const uy = y - 62 + u * 13;
      g.fillStyle(0x111a27, 1).fillRoundedRect(x - 26, uy, 52, 11, 2);
      g.fillStyle(0x1e2a3c, 0.9).fillRect(x - 23, uy + 3, 26, 5);
      for (let i = 0; i < 3; i += 1) {
        const dot = this.keep(this.add.circle(x + 11 + i * 6, uy + 5.5, 1.8,
          i === 0 ? 0x34d399 : t.accent));
        dot.setDepth(DEPTH.furniture + 1).setAlpha(0.25);
        this.serverLights.push(dot);
      }
    }

    // Glass over the front, so it reads as a cabinet and not a crate.
    g.fillStyle(0x93c5fd, 0.06).fillRoundedRect(x - 28, y - 66, 56, 58, 3);
    g.lineStyle(1, 0x5b6b84, 0.45).strokeRoundedRect(x - 28, y - 66, 56, 58, 3);
    g.lineStyle(0, 0, 0);

    this.labelProp(x + 1, y + 12, 'server');
  }

  labelProp(x, y, text) {
    this.keep(this.add.text(x, y, text, {
      fontFamily: 'ui-monospace, monospace', fontSize: '9px',
      color: this.theme.labelInk,
    })).setOrigin(0.5).setDepth(DEPTH.labels);
  }

  /**
   * A desk: a rug, the desk itself with a front face, a monitor on a stand,
   * the things that are actually on a desk, and the chair its agent works
   * from. The agent is drawn on top of the chair.
   */
  drawDesk(x, y) {
    const t = this.theme;
    // Two graphics, not one: the desk and its monitor stand at the far side
    // and the chair at the near side, and a person sits between them. One
    // object could only be wholly in front of a figure or wholly behind it.
    const g = this.keep(this.add.graphics()).setDepth(sortAt(y + 12));
    const front = this.keep(this.add.graphics()).setDepth(sortAt(y + 30));

    // ------------------------------------------------------------ shadow
    //
    // Cast away from the glazing, which is above: so it falls down the
    // screen and a little right, and it is softest at its far edge. A
    // symmetrical blob under the furniture is the thing that most makes a
    // top-down scene look like stickers on a background.
    // Tight and dark where the furniture meets the floor, fading fast —
    // a wide even blob reads as a stain rather than a shadow.
    for (let i = 5; i >= 0; i -= 1) {
      g.fillStyle(0x1a1206, 0.055 - i * 0.006)
        .fillEllipse(x + 3 + i * 0.8, y + 18 + i * 2, 142 + i * 9, 40 + i * 4);
    }

    // -------------------------------------------------------------- legs
    // Drawn before the top, so the top sits on them. Without legs a desk is
    // a plank hovering over the floor.
    g.fillStyle(shade(t.deskDark, -0.35), 1);
    g.fillRect(x - 60, y + 14, 6, 16).fillRect(x + 54, y + 14, 6, 16);
    g.fillStyle(0x0d0906, 0.3).fillRect(x - 60, y + 28, 6, 3)
      .fillRect(x + 54, y + 28, 6, 3);

    // --------------------------------------------------------- the desk
    // Three faces: the top catching the light, the front edge in shade, and
    // a thin dark underside so the board has thickness.
    g.fillStyle(shade(t.deskDark, -0.25), 1).fillRoundedRect(x - 66, y + 4, 132, 6, 2);
    g.fillStyle(t.deskDark, 1).fillRoundedRect(x - 66, y - 2, 132, 10, 3);
    g.fillStyle(t.desk, 1).fillRoundedRect(x - 66, y - 16, 132, 20, 4);
    // Grain along the top, and the lit front lip.
    g.fillStyle(shade(t.desk, -0.1), 0.5);
    for (let i = 0; i < 4; i += 1) {
      g.fillRect(x - 60 + i * 3, y - 13 + i * 4, 118 - i * 7, 1);
    }
    g.fillStyle(0xffffff, 0.14).fillRect(x - 64, y - 15, 128, 2);
    g.fillStyle(0xffffff, 0.07).fillRect(x - 64, y - 2, 128, 1);

    // A pedestal of drawers under one end, with its own shadow line.
    g.fillStyle(shade(t.deskDark, -0.3), 1).fillRoundedRect(x + 26, y + 4, 38, 26, 3);
    g.fillStyle(t.deskDark, 1).fillRoundedRect(x + 26, y + 2, 38, 24, 3);
    g.fillStyle(0x000000, 0.18).fillRect(x + 26, y + 13, 38, 1);
    g.fillStyle(FINISH.brassDim, 0.85).fillRect(x + 36, y + 8, 18, 2)
      .fillRect(x + 36, y + 19, 18, 2);
    g.fillStyle(0xffffff, 0.12).fillRect(x + 36, y + 7, 18, 1);

    // -------------------------------------------------------- the monitor
    // Thin bezel, a screen that is actually lit, and the glow it throws onto
    // the desk in front of it — a monitor that lights nothing reads as a
    // picture of a monitor.
    g.fillStyle(0x000000, 0.25).fillEllipse(x, y - 14, 54, 10);
    g.fillStyle(0x11161f, 1).fillRoundedRect(x - 27, y - 48, 54, 31, 3);
    g.fillStyle(0x070a10, 1).fillRoundedRect(x - 25, y - 46, 50, 26, 2);
    g.fillStyle(t.screen, 0.9).fillRoundedRect(x - 24, y - 45, 48, 24, 2);
    // What is on the screen: a header bar and a few lines of something.
    g.fillStyle(0xffffff, 0.22).fillRect(x - 21, y - 42, 42, 4);
    g.fillStyle(0xffffff, 0.13).fillRect(x - 21, y - 35, 30, 2.5);
    g.fillStyle(0xffffff, 0.1).fillRect(x - 21, y - 30, 36, 2.5);
    g.fillStyle(0xffffff, 0.1).fillRect(x - 21, y - 25, 24, 2.5);
    // Glass: a diagonal sheen across the panel, and the spill below it.
    g.fillStyle(0xffffff, 0.07).fillTriangle(x - 24, y - 21, x - 24, y - 45, x - 2, y - 45);
    g.fillStyle(t.screen, 0.16).fillEllipse(x, y - 13, 70, 13);
    g.fillStyle(t.screen, 0.1).fillEllipse(x, y - 10, 96, 16);
    // Stand: neck and a weighted foot.
    g.fillStyle(0x1b2230, 1).fillRect(x - 4, y - 19, 8, 6);
    g.fillStyle(0x2b3444, 1).fillRoundedRect(x - 14, y - 15, 28, 4, 2);
    g.fillStyle(0xffffff, 0.08).fillRect(x - 13, y - 15, 26, 1);

    // ------------------------------------------------------ what is on it
    // Keyboard with a lit edge, a notepad, a mug with a shadow, a plant.
    g.fillStyle(0x000000, 0.2).fillRoundedRect(x - 17, y - 5, 34, 7, 2);
    g.fillStyle(0x323c52, 1).fillRoundedRect(x - 18, y - 9, 34, 8, 2);
    g.fillStyle(0x475167, 1).fillRect(x - 15, y - 7, 28, 1.5);
    g.fillStyle(0xffffff, 0.1).fillRect(x - 18, y - 9, 34, 1);
    g.fillStyle(0x000000, 0.16).fillRoundedRect(x - 44, y - 6, 16, 10, 1.5);
    g.fillStyle(0xeef2f7, 0.95).fillRoundedRect(x - 46, y - 9, 16, 11, 1.5);
    g.fillStyle(0xcbd5e1, 0.9).fillRect(x - 44, y - 5, 12, 1);
    g.fillStyle(0x000000, 0.22).fillEllipse(x - 53, y + 1, 11, 5);
    g.fillStyle(t.accent, 0.9).fillCircle(x - 54, y - 2, 4.5);
    g.fillStyle(0xffffff, 0.3).fillCircle(x - 55.4, y - 3.6, 1.6);
    g.fillStyle(shade(t.accent, -0.3), 0.8).fillEllipse(x - 54, y - 4.6, 8, 2.4);
    this.plant(g, x + 48, y - 6, 0.34);
    // The cable, which is the detail that says these things are plugged in.
    g.lineStyle(1.5, 0x1b2230, 0.5);
    g.beginPath();
    g.moveTo(x + 2, y - 12);
    g.lineTo(x + 14, y - 4);
    g.lineTo(x + 20, y + 8);
    g.strokePath();
    g.lineStyle(0, 0, 0);

    // ------------------------------------------------------- the chair
    // A task chair from above: castors on a five-star base, a gas lift, a
    // seat pad with a gap to the back, and armrests.
    const cy = y + 42;
    const c = front;
    c.fillStyle(0x1a1206, 0.16).fillEllipse(x + 3, cy + 10, 52, 20);
    // Base and castors.
    c.fillStyle(0x3d4659, 1);
    for (let i = 0; i < 5; i += 1) {
      const a = (i / 5) * Math.PI * 2 + 0.45;
      const ax = x + Math.cos(a) * 17;
      const ay = cy + 9 + Math.sin(a) * 8;
      c.lineStyle(4, 0x3d4659, 1);
      c.beginPath(); c.moveTo(x, cy + 9); c.lineTo(ax, ay); c.strokePath();
      c.lineStyle(0, 0, 0);
      c.fillStyle(0x222a38, 1).fillCircle(ax, ay, 3.2);
      c.fillStyle(0xffffff, 0.1).fillCircle(ax - 0.8, ay - 1, 1.2);
    }
    c.fillStyle(0x2b3444, 1).fillCircle(x, cy + 9, 5);
    // Seat: a shadowed under-edge, the pad, and a highlight where the light
    // from the windows catches its front.
    c.fillStyle(FINISH.chairDark, 1).fillEllipse(x, cy + 3, 38, 17);
    c.fillStyle(FINISH.chair, 1).fillEllipse(x, cy, 38, 17);
    c.fillStyle(0xffffff, 0.07).fillEllipse(x, cy - 3, 30, 9);
    // Backrest, standing up behind the seat with a gap under it.
    c.fillStyle(shade(FINISH.chairDark, -0.2), 1)
      .fillRoundedRect(x - 16, cy + 5, 32, 11, 5);
    c.fillStyle(FINISH.chair, 1).fillRoundedRect(x - 16, cy + 3, 32, 10, 5);
    c.fillStyle(0xffffff, 0.08).fillRect(x - 12, cy + 4, 24, 1.5);
    // Armrests.
    c.fillStyle(FINISH.chairDark, 1)
      .fillRoundedRect(x - 23, cy - 3, 6, 12, 3)
      .fillRoundedRect(x + 17, cy - 3, 6, 12, 3);

    // Handed back so the desk goes when its agent does — otherwise switching
    // floors would leave the old office's furniture behind.
    return [g, front];
  }

  // --------------------------------------------------------- sync + people
  /** Called by React whenever the agent list changes. */
  syncAgents(agents) {
    if (!this.ready) { this.pending = agents; return; }
    this.roster = agents;

    // Roster order — the order `agent_roster()` lays the floor out in — so a
    // phone's two-wide grid runs the departments down the page in the same
    // sequence a wide floor runs them across it.
    const order = [...agents].sort((a, b) =>
      (a.desk_y ?? 0) - (b.desk_y ?? 0) || (a.desk_x ?? 0) - (b.desk_x ?? 0));

    const seen = new Set();
    for (const agent of agents) {
      seen.add(agent.id);
      const at = this.deskAt(agent, order.findIndex((o) => o.id === agent.id));
      const person = this.people.get(agent.id) ?? this.createPerson(agent, at);
      if (person.desk.x !== at.x || person.desk.y !== at.y) this.moveDesk(person, at);
      const changed = person.data.status !== agent.status;
      person.data = agent;
      person.label.setText(agent.name);
      person.roleLabel.setText(agent.role_title ?? agent.department);
      if (changed || person.task === null) this.applyStatus(person, agent);
    }
    for (const [id, person] of this.people) {
      if (!seen.has(id)) { this.destroyPerson(person); this.people.delete(id); }
    }
  }

  /**
   * The room changed shape. Everybody is put back inside it and started over:
   * a position from the old floor can be well outside the new one, and the
   * aisle somebody was walking to is somewhere else now, so following the old
   * route would walk them straight off the edge.
   */
  refit() {
    for (const person of this.people.values()) {
      const edge = this.edgeFor(person);
      person.pos.x = Phaser.Math.Clamp(person.pos.x, edge, this.W - edge);
      person.pos.y = Phaser.Math.Clamp(person.pos.y, WALL_H + 34, this.H - 44);
      this.releaseSpot(person);
      person.path = [];
      person.target = null;
      person.resting = false;
      person.restUntil = 0;
      this.applyStatus(person, person.data);
    }
  }

  /** The floor was rebuilt at another size, so this desk is somewhere else. */
  moveDesk(person, at) {
    for (const part of person.deskArt ?? []) part.destroy();
    person.desk = { ...at };
    person.deskArt = this.drawDesk(at.x, at.y);
    person.seat = { x: at.x, y: at.y + 44 };
    person.standSpot = { x: at.x + 62, y: at.y + 40 };
    this.releaseSpot(person);
    this.applyStatus(person, person.data);
  }

  createPerson(agent, at) {
    const colour = SPRITE_COLOURS[agent.avatar_sprite_key] ?? SPRITE_COLOURS.staff_default;
    const skin = SKIN_TONES[Math.abs(hash(agent.id)) % SKIN_TONES.length];

    const desk = at ?? { x: agent.desk_x, y: agent.desk_y };
    const deskArt = this.drawDesk(desk.x, desk.y);
    // The figure: shadow, legs, torso, arms, head. Parts rotate at the joint,
    // which is why each limb has its origin at the top.
    const body = this.add.container(desk.x, desk.y + 44).setDepth(sortAt(desk.y + 44));
    const shadow = this.add.ellipse(0, 20, 26, 8, 0x000000, 0.28);
    const legL = this.add.rectangle(-4, 4, 5, 15, TROUSERS).setOrigin(0.5, 0);
    const legR = this.add.rectangle(4, 4, 5, 15, TROUSERS).setOrigin(0.5, 0);
    const torso = this.add.rectangle(0, -12, 17, 18, colour).setOrigin(0.5, 0);
    const armL = this.add.rectangle(-10, -10, 4, 14, colour).setOrigin(0.5, 0);
    const armR = this.add.rectangle(10, -10, 4, 14, colour).setOrigin(0.5, 0);
    const head = this.add.circle(0, -20, 7, skin);
    const hair = this.add.rectangle(0, -25, 14, 6, 0x1f2937).setOrigin(0.5, 0.5);
    const marker = this.add.circle(0, -36, 5, 0x64748b);

    body.add([shadow, legL, legR, armL, armR, torso, head, hair, marker]);
    body.setSize(40, 56);
    body.setScale(1.15);
    body.setInteractive({ useHandCursor: true });
    body.on('pointerdown', () => this.onSelect?.(this.people.get(agent.id)?.data ?? agent));
    body.on('pointerover', () => body.setScale(Math.sign(body.scaleX) * 1.3, 1.3));
    body.on('pointerout', () => body.setScale(Math.sign(body.scaleX) * 1.15, 1.15));

    // Name on top, what they do underneath — the same two lines a real desk
    // nameplate carries.
    const label = this.add.text(desk.x, desk.y + 58, agent.name, {
      fontFamily: 'ui-sans-serif, system-ui', fontSize: '11px', color: '#e8eef8',
      backgroundColor: '#0b1120', padding: { x: 5, y: 2 },
    }).setOrigin(0.5, 0).setDepth(DEPTH.labels);
    const roleLabel = this.add.text(desk.x, desk.y + 72, agent.role_title ?? agent.department, {
      fontFamily: 'ui-monospace, monospace', fontSize: '9px', color: '#9ab0d0',
      backgroundColor: '#0b1120', padding: { x: 5, y: 2 },
    }).setOrigin(0.5, 0).setDepth(DEPTH.labels);

    const statusText = this.add.text(desk.x, desk.y - 6, '', {
      fontFamily: 'ui-monospace, monospace', fontSize: '10px', color: '#94a3b8',
    }).setOrigin(0.5).setDepth(DEPTH.labels);

    const person = {
      id: agent.id, data: agent, body, label, roleLabel, statusText, deskArt,
      parts: { legL, legR, armL, armR, torso, head, hair, marker, shadow },
      desk,
      seat: { x: desk.x, y: desk.y + 44 },
      standSpot: { x: desk.x + 62, y: desk.y + 40 },
      pos: { x: desk.x, y: desk.y + 44 },
      target: null,
      path: [],            // remaining waypoints of the current route
      claim: null,         // the spot this person is holding
      task: null,          // 'SIT' | 'STAND' | 'WANDER' | 'STOPPED'
      resting: false,      // sitting somewhere that is not their desk
      phase: rand(0, 10),  // keeps the crowd out of lockstep
      // Their own lane. Everybody routes through the same few aisle corners,
      // and two people aiming at one identical point stand on each other and
      // shove instead of walking, so each keeps a fixed offset of their own.
      laneY: rand(-17, 17),
      laneX: rand(-17, 17),
      stride: 0,
      facing: 1,
      restUntil: 0,
    };
    this.people.set(agent.id, person);
    return person;
  }

  destroyPerson(person) {
    this.releaseSpot(person);
    for (const part of person.deskArt ?? []) part.destroy();
    person.body.destroy();
    person.label.destroy();
    person.roleLabel.destroy();
    person.statusText.destroy();
  }

  /**
   * One place decides what a status looks like — and what the person does
   * about it. Everything else is animation.
   */
  applyStatus(person, agent) {
    const style = STATUS_STYLE[agent.status] ?? STATUS_STYLE.IDLE;
    if (agent.status !== 'IDLE') this.releaseSpot(person);
    person.parts.marker.setFillStyle(style.ring);
    person.statusText.setText(style.label).setColor(style.text);
    const dim = agent.status === 'PAUSED' ? 0.45 : 1;
    person.body.setAlpha(dim);
    person.label.setAlpha(dim);
    person.roleLabel.setAlpha(dim);

    person.path = [];
    person.resting = false;
    if (agent.status === 'WORKING') {
      person.task = 'SIT';
      this.routeTo(person, { ...person.seat });
    } else if (agent.status === 'AWAITING_APPROVAL') {
      person.task = 'STAND';
      this.routeTo(person, { ...person.standSpot });
    } else if (agent.status === 'PAUSED') {
      person.task = 'STOPPED';
      person.target = null;
    } else {
      person.task = 'WANDER';
      person.restUntil = 0;
    }
    person.target = person.path.shift() ?? null;

    if (this.reduceMotion) {
      const stop = person.path.at(-1) ?? person.target;
      if (stop) person.pos = { ...stop };
      person.path = [];
      person.target = null;
    }
  }

  /**
   * Lay out a route to `destination`: step into the nearest aisle, follow it
   * across, then step out. Short hops go straight there.
   */
  routeTo(person, destination) {
    const from = person.pos;
    const edge = this.edgeFor(person);
    destination = {
      x: Phaser.Math.Clamp(destination.x, edge, this.W - edge),
      y: Phaser.Math.Clamp(destination.y, WALL_H + 34, this.H - 44),
    };
    person.path = [];
    if (Math.hypot(destination.x - from.x, destination.y - from.y) > 150) {
      const aisleY = nearest(this.aisleRows, (from.y + destination.y) / 2) + person.laneY;
      const aisleX = nearest(this.aisleCols, (from.x + destination.x) / 2) + person.laneX;
      person.path.push({ x: from.x, y: aisleY });
      if (Math.abs(destination.x - from.x) > 200) {
        person.path.push({ x: aisleX, y: aisleY });
      }
      person.path.push({ x: destination.x, y: aisleY });
    }
    person.path.push(destination);
  }

  releaseSpot(person) {
    if (person.claim) {
      person.claim.takenBy = null;
      person.claim = null;
    }
  }

  /**
   * How close to the wall this person may stand: half their own nameplate,
   * because the plate is the widest thing they carry. Nearer than that and
   * the name hangs off the edge of the floor.
   */
  edgeFor(person) {
    return Math.max(44, plateWidth(person) / 2 + 4);
  }

  /** Where an idle person goes next: their own desk, or a free seat somewhere. */
  pickWanderTarget(person) {
    this.releaseSpot(person);

    // Half the time they just potter about their own desk.
    if (Math.random() < 0.5) {
      return {
        x: Phaser.Math.Clamp(person.desk.x + rand(-46, 46),
          this.edgeFor(person), this.W - this.edgeFor(person)),
        y: Phaser.Math.Clamp(person.desk.y + rand(24, 40), WALL_H + 34, this.H - 60),
      };
    }

    // A sofa seats three, but three names side by side are three names you
    // cannot read, so a spot within a plate's width of a taken one is not
    // offered. The cushion stays; nobody sits shoulder to shoulder on it.
    const taken = this.spots.filter((s) => s.takenBy);
    const room = Math.max(PLATE_W, plateWidth(person));
    const free = this.spots.filter((s) => !s.takenBy && !taken.some(
      (t) => Math.abs(t.x - s.x) < room && Math.abs(t.y - s.y) < PLATE_H + 14));
    if (!free.length) return { ...person.seat };

    const spot = free[Math.floor(rand(0, free.length))];
    spot.takenBy = person.id;
    person.claim = spot;
    return { x: spot.x, y: spot.y };
  }

  update(time, delta) {
    const dt = Math.min(delta, 50) / 1000;
    for (const person of this.people.values()) this.step(person, time, dt);
    this.separate(time, dt);
    this.stepServer(time);
  }

  /**
   * The cabinet's lights, driven by what the floor is actually doing rather
   * than by a timer: a desk reads its memory when it picks a job up and
   * writes to it when it learns something, so the server is busy exactly
   * when the desks are. An idle floor leaves it almost dark, which is the
   * honest picture — and the reason it is worth drawing at all.
   */
  stepServer(time) {
    if (!this.serverLights.length) return;
    let working = 0;
    for (const person of this.people.values()) {
      if (person.data?.status === 'WORKING') working += 1;
    }
    // Something always ticks over, or a quiet floor looks unplugged.
    const floor = 0.18;
    const busy = Math.min(1, working / 3);
    for (let i = 0; i < this.serverLights.length; i += 1) {
      // Each light on its own offset, so they chase rather than flash as one.
      const wave = Math.sin(time / (260 - busy * 170) + i * 1.7) * 0.5 + 0.5;
      this.serverLights[i].setAlpha(floor + wave * (0.22 + busy * 0.6));
    }
  }

  step(person, time, dt) {
    const { parts } = person;
    person.phase += dt;

    if (!person.target && person.path.length) person.target = person.path.shift();

    if (person.task === 'WANDER' && !person.target && time > person.restUntil) {
      this.routeTo(person, this.pickWanderTarget(person));
      person.target = person.path.shift() ?? null;
      person.resting = false;
    }

    let walking = false;
    if (person.target && !this.reduceMotion) {
      const dx = person.target.x - person.pos.x;
      const dy = person.target.y - person.pos.y;
      const distance = Math.hypot(dx, dy);
      if (distance <= (person.path.length ? WAYPOINT_RADIUS : ARRIVE_RADIUS)) {
        person.pos = { ...person.target };
        person.target = null;
        if (person.task === 'WANDER' && !person.path.length) {
          // Sit down if the spot they claimed is a seat; breaks last longer.
          person.resting = person.claim?.sit === true;
          person.restUntil = time + (person.resting ? rand(5000, 10000) : rand(1500, 4200));
        }
      } else {
        const stepLength = Math.min(WALK_SPEED * dt, distance);
        person.pos.x += (dx / distance) * stepLength;
        person.pos.y += (dy / distance) * stepLength;
        person.stride += stepLength;
        if (Math.abs(dx) > 1.5) person.facing = dx > 0 ? 1 : -1;
        walking = true;
      }
    }

    const atDesk = !walking && person.task === 'SIT';
    const onBreak = !walking && person.resting;
    const seated = atDesk || onBreak;
    const stopped = person.task === 'STOPPED';

    person.body.x = person.pos.x;
    person.body.y = person.pos.y + (seated ? -4 : 0);
    person.body.scaleX = person.facing * 1.15;
    // Name directly under the figure, role flush beneath it: one block.
    person.label.setPosition(person.pos.x, person.pos.y + 22);
    person.roleLabel.setPosition(person.pos.x, person.pos.y + 22 + person.label.height);
    // Two people passing each other will have their plates cross for a moment
    // — a nudge is capped below walking pace on purpose, so it cannot stop
    // that happening. What it must not look like is two sets of words mixed
    // together: the plates are opaque, and the nearer person's sits in front,
    // so a crossing reads as one card over another and comes apart again.
    const front = DEPTH.labels + Math.round(person.pos.y) / 10000;
    person.label.setDepth(front);
    person.roleLabel.setDepth(front);
    // The figure sorts against the furniture by where its feet are, so
    // walking up the room takes somebody behind the desks and walking down
    // brings them in front.
    person.body.setDepth(sortAt(person.pos.y));
    person.statusText.setPosition(person.pos.x, person.pos.y - 46);
    parts.shadow.setVisible(!seated);

    if (this.reduceMotion || stopped) {
      this.poseStill(person, stopped);
      return;
    }

    if (walking) {
      // Legs and arms swing opposite each other; the body bobs on each step.
      const swing = Math.sin(person.stride * 0.26) * 26;
      parts.legL.setAngle(swing);
      parts.legR.setAngle(-swing);
      parts.armL.setAngle(-swing * 0.8);
      parts.armR.setAngle(swing * 0.8);
      parts.torso.y = -12 + Math.abs(Math.sin(person.stride * 0.26)) * -1.2;
      parts.head.y = -20 + Math.abs(Math.sin(person.stride * 0.26)) * -1.2;
      parts.hair.y = parts.head.y - 5;
    } else if (atDesk) {
      // At the desk: thighs forward on the chair, hands on the keyboard.
      parts.legL.setAngle(74);
      parts.legR.setAngle(74);
      const type = Math.sin(person.phase * 9) * 7;
      parts.armL.setAngle(58 + type);
      parts.armR.setAngle(58 - type);
      parts.torso.y = -10;
      parts.head.y = -18 + Math.sin(person.phase * 2.2) * 0.6;
      parts.hair.y = parts.head.y - 5;
    } else if (onBreak) {
      // Sitting in the pantry or the lobby: relaxed, hands in the lap.
      const breathe = Math.sin(person.phase * 1.5) * 1.1;
      parts.legL.setAngle(78);
      parts.legR.setAngle(78);
      parts.armL.setAngle(36 + breathe);
      parts.armR.setAngle(36 - breathe);
      parts.torso.y = -9 + breathe * 0.3;
      parts.head.y = -17 + breathe * 0.4;
      parts.hair.y = parts.head.y - 5;
    } else {
      // Standing: breathing, with a wave while a draft is waiting on you.
      const breathe = Math.sin(person.phase * 1.7) * 1.1;
      parts.legL.setAngle(0);
      parts.legR.setAngle(0);
      parts.torso.y = -12 + breathe * 0.4;
      parts.head.y = -20 + breathe * 0.4;
      parts.hair.y = parts.head.y - 5;
      if (person.data.status === 'AWAITING_APPROVAL') {
        parts.armL.setAngle(-150 + Math.sin(person.phase * 6) * 16);
        parts.armR.setAngle(breathe * 2);
      } else {
        parts.armL.setAngle(breathe * 2);
        parts.armR.setAngle(-breathe * 2);
      }
    }

    // The status marker pulses for anything that wants your attention.
    const status = person.data.status;
    const pulse = status === 'AWAITING_APPROVAL' ? 1 + Math.abs(Math.sin(person.phase * 4)) * 0.5
      : status === 'WORKING' ? 1 + Math.abs(Math.sin(person.phase * 2)) * 0.2 : 1;
    parts.marker.setScale(pulse);
    parts.marker.y = seated ? -32 : -36;
  }

  /**
   * Nobody stands on anyone else. The room kept between two people is the
   * size of a nameplate — wider than it is tall, because a two-line plate is
   * what has to stay readable — and it is kept whether they are moving or
   * not, since a plate printed over another plate is unreadable for as long
   * as the pass takes.
   *
   * The nudge is capped under walking pace, which is the whole point. A shove
   * that beats a step turns two people meeting at the same aisle corner into
   * a scrum: each gets pushed off, each walks straight back, and neither ever
   * arrives — the floor looks frozen. Capped, they ease round each other and
   * carry on. Somebody parked — at their own desk, or sat down on a break —
   * is where they belong, so two of those are left alone.
   */
  separate(time, dt) {
    const crowd = [...this.people.values()].filter((p) => p.task !== 'STOPPED');
    const cap = NUDGE_SPEED * dt;
    for (let i = 0; i < crowd.length; i += 1) {
      for (let j = i + 1; j < crowd.length; j += 1) {
        const a = crowd[i];
        const b = crowd[j];
        const parkedA = isParked(a);
        const parkedB = isParked(b);
        if (parkedA && parkedB) continue;

        // Measure in units of the plate, so the space kept is plate-shaped
        // rather than a circle the width of the widest side — and sized from
        // the two plates Phaser actually laid out, because "Customer Care
        // Agent" needs a good deal more room than a guess would give it.
        const roomX = Math.max(PLATE_W, (plateWidth(a) + plateWidth(b)) / 2);
        const roomY = PLATE_H;
        let nx = (b.pos.x - a.pos.x) / roomX;
        let ny = (b.pos.y - a.pos.y) / roomY;
        let gap = Math.hypot(nx, ny);
        if (gap >= 1) continue;
        if (gap === 0) {                       // exactly on top: pick a side
          nx = (i % 2 ? 1 : -1) * 0.01;
          ny = 0.01;
          gap = Math.hypot(nx, ny);
        }
        const share = (1 - gap) / gap;
        let px = nx * share * roomX;
        let py = ny * share * roomY;
        // Cap what one frame may move them, then split it between the two —
        // or give the lot to whichever one is actually on their feet.
        const length = Math.hypot(px, py);
        if (length > cap) {
          px = (px / length) * cap;
          py = (py / length) * cap;
        }
        if (!parkedA) this.shove(a, -px, -py, parkedB ? 1 : 0.5, time);
        if (!parkedB) this.shove(b, px, py, parkedA ? 1 : 0.5, time);
      }
    }
  }

  /** Move somebody aside, inside the room, and get them walking again. */
  shove(person, dx, dy, weight, time) {
    const edge = this.edgeFor(person);
    person.pos.x = Phaser.Math.Clamp(person.pos.x + dx * weight, edge, this.W - edge);
    person.pos.y = Phaser.Math.Clamp(person.pos.y + dy * weight, WALL_H + 34, this.H - 44);
    // Being jostled while you are stood about is a reason to move on, not to
    // stand there being jostled.
    if (person.task === 'WANDER' && !person.target && !person.resting) {
      person.restUntil = Math.min(person.restUntil, time + 500);
    }
  }

  /** Paused (or reduced-motion): a still figure, no idling, no typing. */
  poseStill(person, stopped) {
    const { parts } = person;
    const seated = person.task === 'SIT' || person.resting;
    parts.legL.setAngle(seated ? 74 : 0);
    parts.legR.setAngle(seated ? 74 : 0);
    parts.armL.setAngle(stopped ? 6 : seated ? 58 : 0);
    parts.armR.setAngle(stopped ? -6 : seated ? 58 : 0);
    parts.torso.y = -12;
    parts.head.y = stopped ? -18 : -20;     // head down when switched off
    parts.hair.y = parts.head.y - 5;
    parts.marker.setScale(1);
    parts.marker.y = -36;
  }
}

/** How wide this person's nameplate actually came out, in pixels. */
function plateWidth(person) {
  return Math.max(person.label.width, person.roleLabel.width) + 10;
}

/** Parked: sat at their own desk, or sat down somewhere on a break. */
function isParked(person) {
  return person.resting || (person.task === 'SIT' && !person.target);
}

function hash(value) {
  let out = 0;
  for (let i = 0; i < value.length; i += 1) out = (out * 31 + value.charCodeAt(i)) | 0;
  return out;
}

export default function VirtualOfficeCanvas({ agents, floor, onSelectAgent }) {
  const hostRef = useRef(null);
  const gameRef = useRef(null);
  const sceneRef = useRef(null);
  const selectRef = useRef(onSelectAgent);

  selectRef.current = onSelectAgent;

  // Mount Phaser exactly once.
  useEffect(() => {
    const scene = new OfficeScene();
    scene.onSelect = (agent) => selectRef.current?.(agent);
    sceneRef.current = scene;
    // A handle on the scene while developing; stripped from production builds.
    if (import.meta.env.DEV) window.__voScene = scene;

    const game = new Phaser.Game({
      type: Phaser.AUTO,
      parent: hostRef.current,
      width: scene.W,
      height: scene.H,
      backgroundColor: '#1b2334',
      scale: {
        mode: Phaser.Scale.FIT,
        autoCenter: Phaser.Scale.CENTER_HORIZONTALLY,
        // Without this Phaser widens the host div to the game's own width,
        // which pushes the whole page sideways on a phone.
        expandParent: false,
      },
      scene,
    });
    gameRef.current = game;

    return () => { game.destroy(true); gameRef.current = null; sceneRef.current = null; };
  }, []);

  // Fit the room to the box it is in. A wide screen gets the floor as drawn;
  // a phone gets it rebuilt two desks across. Watched rather than measured
  // once, because the Floor tab is hidden until it is tapped — a hidden box
  // measures zero, and the observer fires the moment it is shown.
  useEffect(() => {
    const host = hostRef.current;
    if (!host || typeof ResizeObserver === 'undefined') return undefined;
    const fit = () => {
      const scene = sceneRef.current;
      const width = host.clientWidth;
      if (!scene?.ready || !width) return;
      const changed = scene.resizeTo(width, (agents ?? []).length);
      // The box needs a height of its own. Phaser's FIT scales the floor to
      // its parent, and the parent's height comes from the canvas inside it —
      // so while the Floor tab is closed the box is zero tall, FIT scales to
      // zero, and opening the tab shows nothing at all. Setting the height to
      // the floor's own aspect at this width breaks that circle.
      host.style.height = `${Math.round(scene.H * (width / scene.W))}px`;
      if (!changed) { gameRef.current?.scale.refresh(); return; }
      scene.drawRoom();
      scene.syncAgents(scene.roster ?? agents ?? []);
      scene.refit();
      // Resized on the next frame, once the browser has actually given the
      // box the height set above: Phaser scales the floor to its parent, and
      // measuring that parent before the layout lands fits it to the old one.
      requestAnimationFrame(() => {
        // setGameSize, not resize: under FIT the game's own size is fixed and
        // resize() only touches the canvas, leaving the floor scaled to the
        // dimensions it was built with.
        gameRef.current?.scale.setGameSize(scene.W, scene.H);
        gameRef.current?.scale.refresh();
      });
    };
    const observer = new ResizeObserver(fit);
    observer.observe(host);
    fit();
    return () => observer.disconnect();
  }, [agents]);

  // Which office this is, then who is in it. The order matters: the room is
  // rebuilt first so the people are placed in the room they are actually in.
  useEffect(() => {
    sceneRef.current?.setFloor(floor ?? null);
    sceneRef.current?.syncAgents(agents ?? []);
  }, [agents, floor]);

  // The floor fits the box it is given at every width — two desks across on
  // a phone, five on a laptop — so nothing here ever scrolls sideways.
  return (
    <div className="w-full overflow-hidden rounded-xl border border-slate-800">
      <div ref={hostRef} className="w-full" />
    </div>
  );
}

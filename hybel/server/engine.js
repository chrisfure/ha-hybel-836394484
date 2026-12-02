// Forretningslogikk: synlige enheter, grenser, egendefinerte scener, automasjoner og høy ventilasjon.
import { EventEmitter } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { defaultData } from './store.js';
import { log } from './log.js';
import { Extras } from './extras.js';
import { Pairing } from './pairing.js';
import { Advisor } from './advisor.js';
import { Stats } from './stats.js';
import { readdirSync, readFileSync as readF } from 'node:fs';
import { join as pjoin, dirname as pdir } from 'node:path';
import { fileURLToPath as f2p } from 'node:url';

// Fingeravtrykk av nettsidene: endres ved hver oppdatering, så åpne sider kan laste seg inn på nytt.
const BUILD = (() => {
  const h = createHash('sha1');
  const root = process.env.WEB_ROOT || pjoin(pdir(f2p(import.meta.url)), '..', 'web');
  try {
    for (const dir of ['tenant', 'admin', 'shared']) {
      for (const f of readdirSync(pjoin(root, dir)).sort()) if (/\.(js|css|html)$/.test(f)) h.update(readF(pjoin(root, dir, f)));
    }
  } catch {}
  return h.digest('hex').slice(0, 10);
})();

export const KINDS = ['light', 'heat', 'vent', 'climate', 'button'];
export const VENT_MODES = ['away', 'low', 'normal', 'high'];
export const ICONS = ['home', 'pot', 'drop', 'sofa', 'book', 'moon', 'door', 'sun', 'tv', 'bed', 'star', 'leaf'];
export const CLIMATE_MODES = ['off', 'heat', 'cool', 'heat_cool', 'auto', 'dry', 'fan_only'];
const MAX_SCENES = 16;
const MAX_AUTOMATIONS = 30;
const MAX_STEPS = 5;
const FADE_MINUTES = [0, 1, 2, 5, 10, 15, 20, 30, 45, 60]; // ekstra tidspunkt per automasjon
const RUN_WINDOW_MS = 10 * 60000;
const STATE_COOLDOWN_MS = 10 * 60000;
const REVERT_OPTIONS = [0, 5, 10, 15, 30, 60, 120, 240];

const FAN_ALIASES = {
  low: ['low', 'lav', '1', 'min', 'minimum'],
  normal: ['medium', 'normal', 'mid', 'middle', '2', 'auto'],
  high: ['high', 'høy', '3', 'max', 'maximum', 'boost']
};

export const keyOf = (entityId) => createHash('sha1').update(entityId).digest('hex').slice(0, 10);
const newId = () => randomBytes(5).toString('hex');
const unavailable = (st) => !st || st.state === 'unavailable' || st.state === 'unknown';
const pad = (n) => String(n).padStart(2, '0');
const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const isoDay = (d) => ((d.getDay() + 6) % 7) + 1; // man=1 … søn=7
const validTemp = (t) => typeof t === 'number' && t >= 0 && t <= 50;
const minutesOf = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m; };
// Trådløse knapper: bruk trykk og hold (slipp er sjelden nyttig).
const buttonEvents = (st) => (st?.attributes?.event_types || []).filter((t) => !/release/i.test(t));
const isTime = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v));

// Lysområde: leietakeren ser 1–100 %, men lyset bruker bare utleiers område (f.eks. 21–50 % ekte).
const lightRange = (e) => {
  const lo = Math.min(99, Math.max(1, Math.round(Number(e.min_pct) || 1)));
  const hi = Math.min(100, Math.max(lo + 1, Math.round(Number(e.max_pct) || 100)));
  return [lo, hi];
};
export const toReal = (e, shown) => {
  if (shown <= 0) return 0;
  const [lo, hi] = lightRange(e);
  return Math.round(lo + ((Math.min(100, shown) - 1) * (hi - lo)) / 99);
};
export const toShown = (e, real) => {
  if (real <= 0) return 0;
  const [lo, hi] = lightRange(e);
  return Math.min(100, Math.max(1, Math.round(1 + ((real - lo) * 99) / (hi - lo))));
};

export class Engine extends EventEmitter {
  constructor({ ha, store }) {
    super();
    this.ha = ha;
    this.store = store;
    this.updateTimer = null;
    this.lastTemp = new Map();
    this.dimLoops = new Map(); // auto_id -> { timer, until, prefix }
    this.extras = new Extras(this);
    this.pairing = new Pairing(this);
    this.stats = new Stats(this);
    this.advisor = new Advisor(this);
    this.pairing.resume();
    ha.on('state', (id, n, o) => this.onState(id, n, o));
    ha.on('status', () => this.changed());
    ha.on('ready', () => { this.recordSun(); this.ensureScenes(); });
    setInterval(() => this.tick().catch((e) => log.warn('Tidsstyrt sjekk feilet:', e.message)), 20000);
  }

  get data() {
    return this.store.data;
  }

  enabled() {
    return this.data.entities.filter((e) => e.enabled);
  }

  // Leietakerens egen rekkefølge (faller tilbake til utleiers).
  ordered() {
    const order = this.data.tenant_order || [];
    const idx = (e) => { const i = order.indexOf(e.entity_id); return i < 0 ? 1000 : i; };
    return this.enabled().map((e, i) => [e, i]).sort((a, b) => idx(a[0]) - idx(b[0]) || a[1] - b[1]).map(([e]) => e);
  }

  // Bytt en enhet med en ny (f.eks. ny ovn eller annen integrasjon) og behold navn, grenser,
  // rekkefølge, automasjoner, scener og statistikk. Gammel historikk følger ikke med.
  replaceEntity(oldId, newId) {
    const d = this.data;
    oldId = String(oldId || ''); newId = String(newId || '');
    const e = d.entities.find((x) => x.entity_id === oldId);
    if (!e) throw new Error('Fant ikke enheten som skal byttes');
    if (!/^[a-z_]+\.[a-z0-9_]+$/.test(newId)) throw new Error('Ugyldig ny enhet');
    if (d.entities.some((x) => x.entity_id === newId)) throw new Error('Den nye enheten er allerede lagt til – fjern den først');
    if (oldId.split('.')[0] !== newId.split('.')[0]) throw new Error('Den nye enheten må være av samme type');
    if (!this.ha.states.has(newId)) throw new Error('Fant ikke den nye enheten i Home Assistant');
    const keep = { archive: d.archive, readings: d.readings, reports: d.reports, payments: d.payments, checklists: d.checklists };
    for (const k of Object.keys(keep)) delete d[k];
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let json = JSON.stringify(d);
    json = json.replace(new RegExp(`(["-])${esc(oldId)}"`, 'g'), `$1${newId}"`).replace(new RegExp(`"${keyOf(oldId)}"`, 'g'), `"${keyOf(newId)}"`);
    const next = JSON.parse(json);
    for (const k of Object.keys(d)) delete d[k];
    Object.assign(d, next, keep);
    for (const k of Object.keys(keep)) if (keep[k] === undefined) delete d[k];
    this.store.save();
    log.info(`Byttet enhet ${oldId} → ${newId}`);
    this.changed();
  }

  byKey(key) {
    return this.enabled().find((e) => keyOf(e.entity_id) === key || e.entity_id === key);
  }

  byId(id) {
    return this.enabled().find((e) => e.entity_id === id);
  }

  state(e) {
    return this.ha.states.get(e.entity_id);
  }

  // ---------- verdier og grenser ----------

  tempRange(e) {
    const L = this.data.limits;
    const a = this.state(e)?.attributes || {};
    let lo = Number.isFinite(Number(e.min_temp)) ? Number(e.min_temp) : L.heat_min;
    let hi = Number.isFinite(Number(e.max_temp)) ? Number(e.max_temp) : L.heat_max;
    if (typeof a.min_temp === 'number') lo = Math.max(lo, Math.ceil(a.min_temp));
    if (typeof a.max_temp === 'number') hi = Math.min(hi, Math.floor(a.max_temp));
    return [Math.round(lo), Math.max(Math.round(lo), Math.round(hi))];
  }

  clampTemp(e, v, strict) {
    const [lo, hi] = this.tempRange(e);
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error('Ugyldig temperatur');
    if (strict && (n > hi || n < lo)) throw new Error(`${e.label}: temperaturen må være mellom ${lo}° og ${hi}°`);
    return Math.min(hi, Math.max(lo, Math.round(n))); // hele grader
  }

  ventModes() {
    return this.data.limits.vent_allow_away ? VENT_MODES : VENT_MODES.filter((m) => m !== 'away');
  }

  climateModes(e) {
    const a = this.state(e)?.attributes || {};
    const list = (a.hvac_modes || ['off', 'heat']).filter((m) => CLIMATE_MODES.includes(m));
    return list.includes('off') ? list : ['off', ...list];
  }

  climateFans(e) {
    return (this.state(e)?.attributes?.fan_modes || []).map(String);
  }

  // strict = true for direkte kommandoer (avviser), false for lagrede verdier (justerer).
  sanitize(e, v, strict = false) {
    if (e.kind === 'light') {
      const n = Math.round(Number(v));
      if (!Number.isFinite(n)) throw new Error('Ugyldig lysstyrke');
      return Math.min(100, Math.max(0, n));
    }
    if (e.kind === 'heat') return this.clampTemp(e, v, strict);
    if (e.kind === 'vent') {
      if (!VENT_MODES.includes(v)) throw new Error('Ugyldig ventilasjonsnivå');
      if (v === 'away' && !this.data.limits.vent_allow_away) {
        if (strict) throw new Error('Bortemodus på ventilasjonen er ikke tillatt');
        return 'low';
      }
      return v;
    }
    if (e.kind === 'climate') {
      const cur = this.currentValue(e) || {};
      const src = typeof v === 'object' && v ? v : {};
      const modes = this.climateModes(e);
      const mode = src.mode ?? cur.mode ?? 'off';
      if (!modes.includes(mode)) {
        if (strict) throw new Error(`${e.label} støtter ikke denne modusen`);
      }
      const out = { mode: modes.includes(mode) ? mode : 'off' };
      const t = src.temp ?? cur.temp;
      if (t != null) out.temp = this.clampTemp(e, t, strict && src.temp != null);
      const fans = this.climateFans(e);
      const fan = src.fan ?? cur.fan;
      if (fan != null && fans.includes(fan)) out.fan = fan;
      return out;
    }
    throw new Error('Kan ikke styres');
  }

  readTemp(e, t) {
    if (validTemp(t)) {
      this.lastTemp.set(e.entity_id, t);
      return t;
    }
    return this.lastTemp.get(e.entity_id) ?? null; // Zigbee-termostater kan rapportere søppel (f.eks. -2713)
  }

  currentValue(e) {
    if (e.kind === 'button') return null;
    const st = this.state(e);
    if (unavailable(st)) return null;
    const a = st.attributes || {};
    if (e.kind === 'light') {
      if (st.state !== 'on') return 0;
      return a.brightness == null ? 100 : toShown(e, Math.max(1, Math.round(a.brightness / 2.55)));
    }
    if (e.kind === 'heat') return this.readTemp(e, a.temperature);
    if (e.kind === 'vent') {
      if (String(a.preset_mode || '').toLowerCase() === 'away') return 'away';
      const fm = String(a.fan_mode || '').toLowerCase();
      for (const [mode, names] of Object.entries(FAN_ALIASES)) if (names.includes(fm)) return mode;
      const list = (a.fan_modes || []).map((m) => String(m).toLowerCase());
      const i = list.indexOf(fm);
      if (i < 0) return null;
      return i === 0 ? 'low' : i === list.length - 1 ? 'high' : 'normal';
    }
    if (e.kind === 'climate') {
      const out = { mode: st.state };
      const t = this.readTemp(e, a.temperature);
      if (t != null) out.temp = t;
      if (a.fan_mode != null) out.fan = String(a.fan_mode);
      return out;
    }
    return null;
  }

  // ---------- styring ----------

  fanModeFor(attrs, mode) {
    const list = attrs.fan_modes || ['low', 'medium', 'high'];
    const lower = list.map((m) => String(m).toLowerCase());
    for (const alias of FAN_ALIASES[mode]) {
      const i = lower.indexOf(alias);
      if (i >= 0) return list[i];
    }
    if (mode === 'low') return list[0];
    if (mode === 'high') return list[list.length - 1];
    return list[Math.floor((list.length - 1) / 2)];
  }

  async setValue(e, v) {
    const id = e.entity_id;
    const st = this.state(e);
    const a = st?.attributes || {};
    if (e.kind === 'light') {
      if (v <= 0) return this.ha.callService('light', 'turn_off', { entity_id: id });
      const modes = a.supported_color_modes || [];
      const dimmable = !(modes.length === 1 && modes[0] === 'onoff');
      return this.ha.callService('light', 'turn_on', dimmable ? { entity_id: id, brightness_pct: toReal(e, v) } : { entity_id: id });
    }
    if (e.kind === 'heat') {
      const data = { entity_id: id, temperature: Math.round(v) };
      if (st?.state === 'off' && (a.hvac_modes || []).includes('heat')) data.hvac_mode = 'heat';
      return this.ha.callService('climate', 'set_temperature', data);
    }
    if (e.kind === 'vent') {
      const presets = (a.preset_modes || []).map((p) => String(p).toLowerCase());
      if (v === 'away') return this.ha.callService('climate', 'set_preset_mode', { entity_id: id, preset_mode: 'away' });
      const cur = String(a.preset_mode || 'none').toLowerCase();
      if (cur !== 'none' && presets.includes('none')) {
        await this.ha.callService('climate', 'set_preset_mode', { entity_id: id, preset_mode: 'none' });
      }
      return this.ha.callService('climate', 'set_fan_mode', { entity_id: id, fan_mode: this.fanModeFor(a, v) });
    }
    if (e.kind === 'climate') {
      if (v.mode === 'off') return this.ha.callService('climate', 'set_hvac_mode', { entity_id: id, hvac_mode: 'off' });
      if (st?.state !== v.mode) await this.ha.callService('climate', 'set_hvac_mode', { entity_id: id, hvac_mode: v.mode });
      if (v.temp != null && Math.round(this.readTemp(e, a.temperature) ?? -99) !== v.temp) {
        await this.ha.callService('climate', 'set_temperature', { entity_id: id, temperature: v.temp });
      }
      if (v.fan != null && String(a.fan_mode) !== v.fan) await this.ha.callService('climate', 'set_fan_mode', { entity_id: id, fan_mode: v.fan });
    }
  }

  // Høy ventilasjon går tilbake av seg selv – også når en scene eller automasjon slår den på.
  noteVent(e, v) {
    const d = this.data;
    const prev = this.currentValue(e);
    if (v === 'high' && prev !== 'high') {
      const minutes = Math.min(d.tenant_prefs.boost_minutes || 30, d.limits.boost_max_minutes);
      d.boost = { entity_id: e.entity_id, until: Date.now() + minutes * 60000, return_to: prev && prev !== 'high' ? prev : 'normal' };
    } else if (v !== 'high' && d.boost?.entity_id === e.entity_id) {
      d.boost = null;
    }
    this.store.save();
  }

  async applyValues(values) {
    const jobs = this.enabled()
      .filter((e) => values[e.entity_id] !== undefined)
      .map((e) => {
        const v = this.sanitize(e, values[e.entity_id]);
        if (e.kind === 'vent') this.noteVent(e, v);
        return this.setValue(e, v).catch((err) => {
          log.warn(`Kunne ikke styre ${e.entity_id}:`, err.message);
          throw err;
        });
      });
    const res = await Promise.allSettled(jobs);
    const failed = res.filter((r) => r.status === 'rejected').length;
    if (failed) throw new Error(failed === jobs.length ? 'Fikk ikke kontakt med enhetene' : 'Noen enheter svarte ikke');
  }

  // ---------- scener ----------

  suggestedScenes() {
    const ents = this.enabled();
    const all = (kind, v) => Object.fromEntries(ents.filter((e) => e.kind === kind).map((e) => [e.entity_id, v]));
    const heat = (v) => Object.fromEntries(ents.filter((e) => e.kind === 'heat').map((e) => [e.entity_id, this.clampTemp(e, v)]));
    const vent = (v) => Object.fromEntries(ents.filter((e) => e.kind === 'vent').map((e) => [e.entity_id, this.sanitize(e, v)]));
    // Scener styrer bare lys. Varme og ventilasjon styres for seg.
    void heat; void vent;
    const list = [
      { name: 'Matlaging', icon: 'pot', values: all('light', 90) },
      { name: 'Kos', icon: 'sofa', values: all('light', 30) },
      { name: 'Lesestund', icon: 'book', values: all('light', 70) },
      { name: 'Natt', icon: 'moon', values: all('light', 0) }
    ];
    return list.filter((s) => Object.keys(s.values).length).map((s) => ({ id: newId(), ...s }));
  }

  ensureScenes() {
    if (this.data.scenes === null && this.enabled().length) {
      this.data.scenes = this.suggestedScenes();
      this.store.save();
      log.info(`Laget ${this.data.scenes.length} forslag til scener.`);
    }
    return this.data.scenes || [];
  }

  // Bare enheter som fortsatt er synlige, med verdier innenfor grensene.
  cleanValues(values) {
    const out = {};
    for (const e of this.enabled()) {
      if (values?.[e.entity_id] === undefined) continue;
      try { out[e.entity_id] = this.sanitize(e, values[e.entity_id]); } catch {}
    }
    return out;
  }

  // Scener styrer bare lys – eventuelle eldre verdier for varme/ventilasjon ignoreres.
  sceneValues(sc) {
    const v = this.cleanValues(sc.values);
    for (const id of Object.keys(v)) if (this.byId(id)?.kind !== 'light') delete v[id];
    return v;
  }

  scenes() {
    return this.ensureScenes().filter((sc) => Object.keys(this.sceneValues(sc)).length);
  }

  // Bare den sist valgte scenen regnes som aktiv, og bare så lenge lysene fortsatt står slik.
  activeSceneId() {
    const id = this.data.active_scene;
    const sc = id && this.scenes().find((x) => x.id === id);
    return sc && this.sceneMatches(this.sceneValues(sc)) ? id : null;
  }

  valueMatches(e, cur, want) {
    if (cur === null || cur === undefined) return false;
    if (e.kind === 'light') {
      if ((cur > 0) !== (want > 0)) return false;
      return !(cur > 0 && Math.abs(toReal(e, cur) - toReal(e, want)) > 2);
    }
    if (e.kind === 'heat') return Math.abs(cur - want) <= 0.5;
    if (e.kind === 'climate') {
      if (cur.mode !== want.mode) return false;
      if (want.mode === 'off') return true;
      if (want.temp != null && (cur.temp == null || Math.abs(cur.temp - want.temp) > 0.5)) return false;
      return want.fan == null || cur.fan === want.fan;
    }
    return cur === want;
  }

  sceneMatches(values) {
    if (!Object.keys(values).length) return false;
    for (const e of this.enabled()) {
      if (values[e.entity_id] === undefined) continue;
      if (!this.valueMatches(e, this.currentValue(e), values[e.entity_id])) return false;
    }
    return true;
  }

  async activateScene(id) {
    const sc = this.ensureScenes().find((s) => s.id === id);
    if (!sc) throw new Error('Scenen finnes ikke');
    log.info('Scene:', sc.name);
    this.data.active_scene = sc.id;
    this.store.save();
    this.changed();
    await this.applyValues(this.sceneValues(sc));
  }

  // Verdier fra leietaker (nøkler) → entity_id, med streng kontroll.
  valuesFromKeys(input) {
    const values = {};
    for (const [key, v] of Object.entries(input || {})) {
      const e = this.byKey(key);
      if (e) values[e.entity_id] = this.sanitize(e, v, true);
    }
    return values;
  }

  toKeys(values) {
    return Object.fromEntries(Object.entries(this.cleanValues(values)).map(([id, v]) => [keyOf(id), v]));
  }

  saveScene(input) {
    const d = this.data;
    const scenes = this.ensureScenes();
    const name = String(input?.name || '').trim().slice(0, 30);
    if (!name) throw new Error('Scenen må ha et navn');
    const icon = ICONS.includes(input.icon) ? input.icon : 'star';
    const values = this.valuesFromKeys(input.values);
    for (const id of Object.keys(values)) if (this.byId(id)?.kind !== 'light') delete values[id];
    if (!Object.keys(values).length) throw new Error('Velg minst ett lys scenen skal styre');
    const existing = scenes.find((s) => s.id === input.id);
    if (existing) Object.assign(existing, { name, icon, values });
    else {
      if (scenes.length >= MAX_SCENES) throw new Error(`Du kan ha maks ${MAX_SCENES} scener`);
      scenes.push({ id: newId(), name, icon, values });
    }
    d.scenes = scenes;
    this.store.save();
  }

  deleteScene(id) {
    const d = this.data;
    d.scenes = this.ensureScenes().filter((s) => s.id !== id);
    for (const a of d.automations) if (a.action?.type === 'scene' && a.action.scene_id === id) a.enabled = false;
    this.store.save();
  }

  moveScene(id, dir) {
    const list = this.ensureScenes();
    const i = list.findIndex((s) => s.id === id);
    const j = i + (dir < 0 ? -1 : 1);
    if (i < 0 || j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    this.store.save();
  }

  moveEntity(key, dir) {
    const list = this.ordered().map((e) => e.entity_id);
    const e = this.byKey(key);
    if (!e) return;
    const i = list.indexOf(e.entity_id);
    const j = i + (dir < 0 ? -1 : 1);
    if (i < 0 || j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    this.data.tenant_order = list;
    this.store.save();
  }

  // ---------- automasjoner ----------

  validateAutomation(input) {
    const t = input?.trigger || {};
    let trigger;
    if (t.type === 'time') {
      if (!isTime(t.at)) throw new Error('Ugyldig klokkeslett');
      trigger = { type: 'time', at: t.at };
    } else if (t.type === 'sunset' || t.type === 'sunrise') {
      const off = Math.round(Number(t.offset) || 0);
      if (off < -180 || off > 180) throw new Error('Forskyvningen må være innenfor ±3 timer');
      trigger = { type: t.type, offset: off };
    } else if (t.type === 'arrive' || t.type === 'leave') {
      if (!this.presenceIds().length) throw new Error('Hjemme/borte er ikke satt opp av utleier');
      trigger = { type: t.type };
    } else if (t.type === 'light') {
      const e = this.byKey(t.entity);
      if (!e || e.kind !== 'light') throw new Error('Velg et lys');
      if (!['on', 'off'].includes(t.to)) throw new Error('Velg på eller av');
      trigger = { type: 'light', entity_id: e.entity_id, to: t.to };
    } else if (t.type === 'humidity' && !input.id) {
      throw new Error('Automasjoner på luftfuktighet er ikke lenger tilgjengelig');
    } else if (t.type === 'humidity') {
      const e = this.byKey(t.entity);
      if (!e || e.kind !== 'vent') throw new Error('Velg ventilasjonen');
      const above = Math.round(Number(t.above));
      if (!(above >= 30 && above <= 95)) throw new Error('Luftfuktigheten må være mellom 30 og 95 %');
      trigger = { type: 'humidity', entity_id: e.entity_id, above };
    } else if (t.type === 'button') {
      const e = this.byKey(t.entity);
      if (!e || e.kind !== 'button') throw new Error('Velg en knapp');
      if (!buttonEvents(this.state(e)).includes(t.event)) throw new Error('Velg hvilket trykk');
      trigger = { type: 'button', entity_id: e.entity_id, event: t.event };
    } else throw new Error('Velg når automasjonen skal kjøre');

    let window = null;
    if (input.window && ['light', 'humidity', 'button', 'arrive', 'leave'].includes(trigger.type)) {
      if (!isTime(input.window.from) || !isTime(input.window.to)) throw new Error('Ugyldig tidsrom');
      window = { from: input.window.from, to: input.window.to };
    }
    const days = [...new Set((input.days || []).map(Number).filter((n) => n >= 1 && n <= 7))].sort();
    if (!days.length) throw new Error('Velg minst én dag');

    const a = input.action || {};
    let action;
    if (a.type === 'scene') {
      if (!this.ensureScenes().some((s) => s.id === a.scene_id)) throw new Error('Velg en scene');
      action = { type: 'scene', scene_id: a.scene_id };
    } else if (a.type === 'lights_off') action = { type: 'lights_off' };
    else if (a.type === 'dim') {
      const ids = [...new Set((a.entities || []).map((k) => this.byKey(k)).filter((e) => e && e.kind === 'light').map((e) => e.entity_id))];
      if (!ids.length) throw new Error('Velg minst ett lys å dimme');
      if (!['up', 'down'].includes(a.dir)) throw new Error('Velg lysere eller mørkere');
      const step = Number(a.step);
      if (![5, 10, 20].includes(step)) throw new Error('Ugyldig trinn');
      action = { type: 'dim', entities: ids, dir: a.dir, step };
    } else if (a.type === 'fade') {
      // Gradvis lys: fra nåværende lysstyrke til «to» % over «minutes» minutter.
      const ids = [...new Set((a.entities || []).map((k) => this.byKey(k)).filter((e) => e && e.kind === 'light').map((e) => e.entity_id))];
      if (!ids.length) throw new Error('Velg minst ett lys');
      const to = Math.round(Number(a.to));
      if (!(to >= 0 && to <= 100)) throw new Error('Ugyldig lysstyrke');
      const minutes = Math.round(Number(a.minutes));
      if (!FADE_MINUTES.includes(minutes)) throw new Error('Ugyldig varighet');
      action = { type: 'fade', entities: ids, to, minutes };
    } else if (a.type === 'set') {
      const values = this.valuesFromKeys(a.values);
      if (!Object.keys(values).length) throw new Error('Velg minst én enhet automasjonen skal styre');
      action = { type: 'set', values };
    } else throw new Error('Velg hva som skal skje');

    const revert = Math.round(Number(input.revert_after) || 0);
    if (!REVERT_OPTIONS.includes(revert)) throw new Error('Ugyldig tid for å gjøre om');

    // Flere tidspunkt i samme automasjon (f.eks. bad 20° kl. 23 og 23° kl. 06.30).
    let steps = [];
    if (Array.isArray(input.steps) && input.steps.length) {
      if (!['time', 'sunset', 'sunrise'].includes(trigger.type) || action.type !== 'set') throw new Error('Flere tidspunkt krever tid/sol og «Velg enheter selv»');
      if (input.steps.length > MAX_STEPS) throw new Error(`Maks ${MAX_STEPS + 1} tidspunkt i én automasjon`);
      const seen = new Set([trigger.type === 'time' ? trigger.at : trigger.type]);
      steps = input.steps.map((st) => {
        if (!isTime(st?.trigger?.at)) throw new Error('Ugyldig klokkeslett');
        if (seen.has(st.trigger.at)) throw new Error('To tidspunkt kan ikke være like');
        seen.add(st.trigger.at);
        const values = this.valuesFromKeys(st.action?.values);
        if (!Object.keys(values).length) throw new Error('Velg verdier for hvert tidspunkt');
        return { trigger: { type: 'time', at: st.trigger.at }, action: { type: 'set', values } };
      });
    }
    // Betingelse: bare når noen er hjemme / når ingen er hjemme.
    let presence = null;
    if (['home', 'away'].includes(input.presence) && !['arrive', 'leave'].includes(trigger.type)) {
      if (!this.presenceIds().length) throw new Error('Hjemme/borte er ikke satt opp av utleier');
      presence = input.presence;
    }
    const name = String(input.name ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 40);
    return { name, trigger, window, days, action, revert_after: steps.length || action.type === 'fade' ? 0 : revert, steps, presence };
  }

  // Faste automasjoner for en lysknapp, satt opp av utleier: opp = på, ned = av, hold = dim.
  // Følger hybelen (beholdes ved leietakerbytte) og kan ikke endres av leietaker.
  fixedAutomations() {
    const f = this.data.fixed_button;
    if (!f?.entity_id || !f.light || !f.n) return [];
    const light = this.byId(f.light);
    if (!light || light.kind !== 'light') return [];
    const ev = (dir, how) => `button_${f.n}_${dir}_${how}`;
    const mk = (suffix, event, action) => ({ id: `fixed-${suffix}`, fixed: true, enabled: true, trigger: { type: 'button', entity_id: f.entity_id, event }, days: [1, 2, 3, 4, 5, 6, 7], action });
    return [
      mk('on', ev('up', 'press'), { type: 'light_on', entities: [f.light] }),
      mk('off', ev('down', 'press'), { type: 'light_off', entities: [f.light] }),
      mk('up', ev('up', 'hold'), { type: 'dim', entities: [f.light], dir: 'up', step: 8 }),
      mk('down', ev('down', 'hold'), { type: 'dim', entities: [f.light], dir: 'down', step: 8 })
    ];
  }

  allAutomations() {
    const fixed = this.fixedAutomations();
    const taken = new Set(fixed.map((a) => `${a.trigger.entity_id}|${a.trigger.event}`));
    return [...fixed, ...this.data.automations.filter((a) => !(a.trigger.type === 'button' && taken.has(`${a.trigger.entity_id}|${a.trigger.event}`)))];
  }

  saveAutomation(input, { landlord = false } = {}) {
    const d = this.data;
    const clean = this.validateAutomation(input);
    if (clean.trigger.type === 'button' && this.fixedAutomations().some((f) => f.trigger.entity_id === clean.trigger.entity_id && f.trigger.event === clean.trigger.event)) {
      throw new Error('Denne knappen er allerede satt opp fast – velg en annen knapp');
    }
    let auto = d.automations.find((x) => x.id === input.id);
    if (auto) Object.assign(auto, clean);
    else {
      if (d.automations.length >= MAX_AUTOMATIONS) throw new Error(`Du kan ha maks ${MAX_AUTOMATIONS} automasjoner`);
      auto = { id: newId(), enabled: true, ...clean };
      if (landlord) auto.by_landlord = true;
      d.automations.push(auto);
    }
    // Standard: utleier kan gjøre en automasjon til standard. Den tas vare på og legges inn igjen for nye leietakere.
    if (landlord && input.default !== undefined) {
      d.default_automations = (d.default_automations || []).filter((x) => x.id !== auto.id);
      auto.default = Boolean(input.default);
      if (auto.default) d.default_automations.push(JSON.parse(JSON.stringify({ ...auto, enabled: true })));
    } else if (landlord && auto.default) {
      d.default_automations = (d.default_automations || []).map((x) => (x.id === auto.id ? JSON.parse(JSON.stringify({ ...auto, enabled: true })) : x));
    }
    this.markIfPassed(auto);
    this.store.save();
    return auto;
  }

  deleteAutomation(id, { landlord = false } = {}) {
    const d = this.data;
    d.automations = d.automations.filter((a) => a.id !== id);
    if (landlord) d.default_automations = (d.default_automations || []).filter((x) => x.id !== id);
    for (const k of Object.keys(d.auto_runs)) if (k === id || k.startsWith(`${id}#`)) delete d.auto_runs[k];
    d.reverts = (d.reverts || []).filter((r) => r.auto_id !== id);
    this.stopFade(id);
    this.store.save();
  }

  // ---------- gradvis lys ----------
  // Lagres i data.fades så de fortsetter etter omstart. Kjøres fra tick (hvert 20. sek).
  startFade(auto) {
    const a = auto.action;
    const d = this.data;
    const now = Date.now();
    const lights = {};
    for (const id of a.entities) {
      const e = this.byId(id);
      if (!e) continue;
      const cur = this.currentValue(e) ?? 0;
      if (a.to < cur || a.to > cur || a.minutes === 0) lights[id] = { from: cur, last: cur };
    }
    d.fades = (d.fades || []).filter((f) => f.auto_id !== auto.id && !Object.keys(lights).some((id) => f.lights[id]));
    if (!Object.keys(lights).length) return;
    d.fades.push({ auto_id: auto.id, start: now, end: now + a.minutes * 60000, to: a.to, lights });
    this.store.save();
    return this.runFades();
  }

  stopFade(autoId) {
    const d = this.data;
    if (!(d.fades || []).length) return;
    d.fades = d.fades.filter((f) => f.auto_id !== autoId);
  }

  async runFades() {
    const d = this.data;
    if (!(d.fades || []).length) return;
    const now = Date.now();
    const values = {};
    for (const f of d.fades) {
      const p = f.end <= f.start ? 1 : Math.min(1, (now - f.start) / (f.end - f.start));
      for (const [id, l] of Object.entries(f.lights)) {
        const e = this.byId(id);
        if (!e) { delete f.lights[id]; continue; }
        const cur = this.currentValue(e) ?? 0;
        // Har noen endret lyset selv underveis, stopper vi for det lyset.
        if (l.last != null && Math.abs(cur - l.last) > 4 && now - f.start > 30000) { delete f.lights[id]; continue; }
        let v = Math.round(l.from + (f.to - l.from) * p);
        if (f.to > 0 && v < 1) v = 1;
        if (p < 1 && f.to === 0 && v < 1) v = 1; // slå ikke av før til slutt
        if (v !== l.last || p >= 1) { values[id] = v; l.last = v; }
        if (p >= 1) delete f.lights[id];
      }
    }
    d.fades = d.fades.filter((f) => Object.keys(f.lights).length);
    this.store.save();
    if (Object.keys(values).length) await this.applyValues(values).catch((err) => log.warn('Gradvis lys feilet:', err.message));
  }

  // ---------- hjemme/borte ----------
  // Utleier velger device_tracker/person for leietakerens telefon. Nullstilles ved leietakerbytte.
  presenceIds() {
    return (this.data.presence?.entities || []).filter((id) => this.ha.states.has(id));
  }

  // true = noen hjemme, false = alle borte, null = vet ikke (ingen gyldige målinger).
  presenceHome() {
    const ids = this.presenceIds();
    const known = ids.map((id) => this.ha.states.get(id)?.state).filter((s) => s && !['unknown', 'unavailable'].includes(s));
    if (!known.length) return null;
    return known.some((s) => s === 'home');
  }

  presenceOk(auto) {
    if (!auto.presence) return true;
    const h = this.presenceHome();
    if (h === null) return true; // ingen info – ikke stopp automasjonen
    return auto.presence === 'home' ? h : !h;
  }

  setPresence(ids) {
    const list = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter((id) => /^(device_tracker|person)\.[a-z0-9_]+$/.test(id)))].slice(0, 5);
    this.data.presence = { entities: list, last: null };
    this.data.presence.last = this.presenceHome();
    this.store.save();
    this.changed();
  }

  onPresence() {
    const d = this.data;
    const now = this.presenceHome();
    const before = d.presence?.last ?? null;
    if (now === null || now === before) return;
    d.presence.last = now;
    this.store.save();
    this.changed();
    if (before === null) return; // første kjente verdi – ingen overgang
    const type = now ? 'arrive' : 'leave';
    const nowD = new Date();
    for (const auto of this.allAutomations()) {
      if (!auto.enabled || auto.trigger.type !== type) continue;
      if (!auto.days.includes(isoDay(nowD)) || !this.inWindow(auto, nowD)) continue;
      if (Date.now() - (d.auto_last[auto.id] || 0) < 60000) continue;
      this.fire(auto, type);
    }
  }

  // Hvert tidspunkt i en automasjon som egen «enhet» med egen kjørelogg (id, id#1, id#2 …).
  units(auto) {
    const base = [{ ...auto, steps: undefined }];
    for (const [i, st] of (auto.steps || []).entries()) base.push({ ...auto, id: `${auto.id}#${i + 1}`, trigger: st.trigger, action: st.action, revert_after: 0, steps: undefined, parent: auto.id });
    return base;
  }

  // Ikke kjør med en gang hvis tidspunktet i dag allerede har passert.
  markIfPassed(auto) {
    const d = this.data;
    for (const k of Object.keys(d.auto_runs)) if (k.startsWith(`${auto.id}#`)) delete d.auto_runs[k];
    for (const u of this.units(auto)) {
      const due = this.dueToday(u, new Date());
      if (due && due <= Date.now()) d.auto_runs[u.id] = dateKey(new Date());
      else delete d.auto_runs[u.id];
    }
  }

  recordSun() {
    const sun = this.ha.states.get('sun.sun')?.attributes;
    if (!sun) return;
    const cache = this.data.sun_cache;
    for (const [field, kind] of [['next_rising', 'sunrise'], ['next_setting', 'sunset']]) {
      if (!sun[field]) continue;
      const t = new Date(sun[field]);
      if (Number.isNaN(t.getTime())) continue;
      const k = dateKey(t);
      cache[k] = { ...(cache[k] || {}), [kind]: t.getTime() };
    }
    const keys = Object.keys(cache).sort();
    while (keys.length > 5) delete cache[keys.shift()];
    this.store.save();
  }

  dueToday(auto, now) {
    const t = auto.trigger;
    if (t.type === 'time') {
      const [h, m] = t.at.split(':').map(Number);
      const d = new Date(now);
      d.setHours(h, m, 0, 0);
      return d.getTime();
    }
    if (t.type === 'sunset' || t.type === 'sunrise') {
      const base = this.data.sun_cache[dateKey(now)]?.[t.type];
      return base ? base + (t.offset || 0) * 60000 : null;
    }
    return null;
  }

  inWindow(auto, now) {
    if (!auto.window) return true;
    const m = now.getHours() * 60 + now.getMinutes();
    const from = minutesOf(auto.window.from);
    const to = minutesOf(auto.window.to);
    return from <= to ? m >= from && m < to : m >= from || m < to; // over midnatt
  }

  actionEntities(action) {
    if (action.type === 'scene') return Object.keys(this.ensureScenes().find((s) => s.id === action.scene_id)?.values || {});
    // «Slå av alle» hopper over lys utleier har tatt ut (f.eks. utelys).
    if (action.type === 'lights_off') return this.enabled().filter((e) => e.kind === 'light' && e.all_off !== false).map((e) => e.entity_id);
    if (action.type === 'set') return Object.keys(action.values || {});
    if (action.type === 'dim' || action.type === 'fade') return action.entities || [];
    if (action.type === 'heat') return this.enabled().filter((e) => e.kind === 'heat').map((e) => e.entity_id);
    return [];
  }

  async runAutomation(auto) {
    const a = auto.action;
    log.info('Automasjon kjører:', this.describeAutomation(auto));
    if (auto.revert_after) {
      const snapshot = {};
      for (const id of this.actionEntities(a)) {
        const e = this.byId(id);
        const v = e ? this.currentValue(e) : null;
        if (v !== null && v !== undefined) snapshot[id] = v;
      }
      if (Object.keys(snapshot).length) {
        this.data.reverts = (this.data.reverts || []).filter((r) => r.auto_id !== auto.id);
        this.data.reverts.push({ auto_id: auto.id, at: Date.now() + auto.revert_after * 60000, values: snapshot });
        this.store.save();
      }
    }
    if (a.type === 'scene') return this.activateScene(a.scene_id);
    if (a.type === 'lights_off') return this.applyValues(Object.fromEntries(this.actionEntities(a).map((id) => [id, 0])));
    if (a.type === 'set') return this.applyValues(this.cleanValues(a.values));
    if (a.type === 'dim') return this.startDim(auto);
    if (a.type === 'fade') return this.startFade(auto);
    if (a.type === 'light_on' || a.type === 'light_off') {
      // Slå på uten lysstyrke, så lyset kommer tilbake slik det var sist.
      const ids = a.entities.filter((id) => this.byId(id));
      if (ids.length) await this.ha.callService('light', a.type === 'light_on' ? 'turn_on' : 'turn_off', { entity_id: ids });
      this.changed();
      return;
    }
    if (a.type === 'heat') return this.applyValues(Object.fromEntries(this.actionEntities(a).map((id) => [id, a.value])));
  }

  describeAutomation(auto) {
    const t = auto.trigger;
    const label = (id) => this.data.entities.find((e) => e.entity_id === id)?.label || id;
    let when;
    if (t.type === 'time') when = `kl. ${t.at}`;
    else if (t.type === 'sunset' || t.type === 'sunrise') when = `${t.type === 'sunset' ? 'solnedgang' : 'soloppgang'}${t.offset ? ` ${t.offset > 0 ? '+' : ''}${t.offset} min` : ''}`;
    else if (t.type === 'light') when = `${label(t.entity_id)} slås ${t.to === 'on' ? 'på' : 'av'}`;
    else if (t.type === 'button') when = `${label(t.entity_id)}: ${t.event}`;
    else if (t.type === 'arrive') when = 'noen kommer hjem';
    else if (t.type === 'leave') when = 'alle har dratt';
    else when = `luftfuktighet over ${t.above} %`;
    const a = auto.action;
    const what = a.type === 'scene' ? `scene ${this.ensureScenes().find((s) => s.id === a.scene_id)?.name || '(slettet)'}`
      : a.type === 'lights_off' ? 'slå av alle lys'
      : a.type === 'set' ? `styr ${Object.keys(a.values).map(label).join(', ')}`
      : a.type === 'dim' ? `dim ${a.entities.map(label).join(', ')} ${a.dir === 'up' ? 'opp' : 'ned'}`
      : a.type === 'fade' ? `${a.entities.map(label).join(', ')} gradvis til ${a.to} % over ${a.minutes} min`
      : a.type === 'light_on' ? `slå på ${a.entities.map(label).join(', ')}`
      : a.type === 'light_off' ? `slå av ${a.entities.map(label).join(', ')}`
      : `varme ${a.value}°`;
    const more = (auto.steps || []).map((st) => `, kl. ${st.trigger.at}: styr ${Object.entries(st.action.values).map(([id, v]) => `${label(id)} ${typeof v === 'object' ? `${v.mode} ${v.temp ?? ''}` : v}`).join(', ')}`).join('');
    const vals = a.type === 'set' && auto.steps?.length ? ` (${Object.values(a.values).map((v) => (typeof v === 'object' ? `${v.mode} ${v.temp ?? ''}` : v)).join(', ')})` : '';
    const cond = auto.presence === 'home' ? ' (bare når noen er hjemme)' : auto.presence === 'away' ? ' (bare når ingen er hjemme)' : '';
    return `${auto.name ? `«${auto.name}» ` : ''}${when}${cond}: ${what}${vals}${more}${auto.revert_after ? ` (gjør om etter ${auto.revert_after} min)` : ''}`;
  }

  // Ett dimmetrinn for hvert lys. Holdes knappen inne, gjentas trinnet til knappen slippes (maks 8 sek).
  async startDim(auto) {
    const a = auto.action;
    const t = auto.trigger;
    this.stopDim(auto.id);
    const levels = new Map();
    for (const id of a.entities) {
      const e = this.byId(id);
      if (e) levels.set(id, this.currentValue(e) ?? 0);
    }
    const step = async () => {
      const values = {};
      for (const [id, cur] of levels) {
        if (a.dir === 'down' && cur <= 0) continue; // ikke slå på et lys som er av ved nedtrinn
        const next = a.dir === 'up' ? Math.min(100, (cur || 0) + a.step) : Math.max(1, cur - a.step);
        levels.set(id, next);
        values[id] = next;
      }
      if (Object.keys(values).length) await this.applyValues(values).catch(() => {});
    };
    await step();
    const hold = t.type === 'button' && /hold|long/i.test(t.event || '');
    if (!hold) return;
    const prefix = t.event.replace(/_?(hold|long_press|long)$/i, '');
    const loop = { entity: t.entity_id, prefix, until: Date.now() + 8000, busy: false };
    loop.timer = setInterval(async () => {
      if (Date.now() > loop.until) return this.stopDim(auto.id);
      if (loop.busy) return;
      loop.busy = true;
      await step();
      loop.busy = false;
    }, 250);
    this.dimLoops.set(auto.id, loop);
  }

  stopDim(id) {
    const loop = this.dimLoops.get(id);
    if (!loop) return;
    clearInterval(loop.timer);
    this.dimLoops.delete(id);
  }

  async fire(auto, reason) {
    const d = this.data;
    d.auto_last[auto.id] = Date.now();
    this.store.save();
    try {
      await this.runAutomation(auto);
    } catch (err) {
      log.warn(`Automasjon feilet (${reason}):`, err.message);
    }
    this.changed();
  }

  async checkAutomations() {
    const d = this.data;
    const now = new Date();
    const today = dateKey(now);
    for (const auto of this.allAutomations()) {
      if (!auto.enabled || !auto.days.includes(isoDay(now))) continue;
      for (const u of this.units(auto)) {
        if (d.auto_runs[u.id] === today) continue;
        const due = this.dueToday(u, now);
        if (due == null || now.getTime() < due || now.getTime() - due > RUN_WINDOW_MS) continue;
        d.auto_runs[u.id] = today;
        if (!this.presenceOk(auto)) { log.info('Automasjon hoppet over (hjemme/borte):', this.describeAutomation(u)); continue; }
        await this.fire(u, 'tid');
      }
    }
  }

  // Hendelsesstyrte automasjoner (lys på/av, luftfuktighet).
  checkStateTriggers(entityId, newState, oldState) {
    const d = this.data;
    const now = new Date();
    // Slipp av en knapp stopper pågående dimming fra samme knapp.
    const ev = newState?.attributes?.event_type;
    if (ev && /release/i.test(ev) && newState.state !== oldState?.state) {
      const prefix = ev.replace(/_?(short_|long_)?release$/i, '');
      for (const [id, loop] of this.dimLoops) if (loop.entity === entityId && loop.prefix === prefix) this.stopDim(id);
    }
    for (const auto of this.allAutomations()) {
      const t = auto.trigger;
      if (!auto.enabled || t.entity_id !== entityId) continue;
      if (!auto.days.includes(isoDay(now)) || !this.inWindow(auto, now) || !this.presenceOk(auto)) continue;
      const cooldown = t.type === 'button' ? 800 : t.type === 'light' ? 3000 : STATE_COOLDOWN_MS;
      if (Date.now() - (d.auto_last[auto.id] || 0) < cooldown) continue;
      let hit = false;
      if (t.type === 'button') {
        // En hendelse gir ny tidsstempel-tilstand. Ikke reager når HA starter (forrige tilstand mangler/utilgjengelig).
        hit = Boolean(newState && oldState && !unavailable(oldState) && !unavailable(newState) && newState.state !== oldState.state && newState.attributes?.event_type === t.event);
      }
      if (t.type === 'light') {
        const was = oldState?.state;
        const is = newState?.state;
        hit = was && is && was !== is && is === t.to && ['on', 'off'].includes(was);
      } else if (t.type === 'humidity') {
        const before = oldState?.attributes?.current_humidity;
        const after = newState?.attributes?.current_humidity;
        hit = typeof after === 'number' && after > t.above && (typeof before !== 'number' || before <= t.above);
      }
      if (hit) this.fire(auto, t.type);
    }
  }

  async runReverts() {
    const d = this.data;
    const due = (d.reverts || []).filter((r) => Date.now() >= r.at);
    if (!due.length) return;
    d.reverts = d.reverts.filter((r) => Date.now() < r.at);
    this.store.save();
    for (const r of due) {
      log.info('Gjør om automasjon');
      try { await this.applyValues(this.cleanValues(r.values)); } catch (err) { log.warn('Kunne ikke gjøre om:', err.message); }
    }
    this.changed();
  }

  // ---------- leietaker ----------

  touch() {
    this.data.last_tenant_activity = new Date().toISOString();
    this.store.save();
  }

  requireEdit() {
    if (!this.data.tenant_can_edit_scenes) throw new Error('Utleier har låst scener og automasjoner');
  }

  async handleTenant(cmd, ctx = {}) {
    this.touch();
    const d = this.data;
    switch (cmd?.type) {
      case 'set': {
        const e = this.byKey(cmd.key);
        if (!e) throw new Error('Ukjent enhet');
        if (unavailable(this.state(e))) throw new Error(`${e.label} svarer ikke akkurat nå`);
        const v = this.sanitize(e, cmd.value, true);
        if (e.kind === 'vent') this.noteVent(e, v);
        await this.setValue(e, v);
        break;
      }
      case 'pair_start':
        await this.pairing.start(cmd.key);
        break;
      case 'pair_stop':
        await this.pairing.stop('avbrutt av leietaker');
        break;
      case 'all_off':
        await this.applyValues(Object.fromEntries(this.actionEntities({ type: 'lights_off' }).map((id) => [id, 0])));
        break;
      case 'scene':
        await this.activateScene(cmd.id);
        break;
      case 'scene_save':
        this.requireEdit();
        this.saveScene(cmd.scene);
        break;
      case 'scene_delete':
        this.requireEdit();
        this.deleteScene(cmd.id);
        break;
      case 'scene_move':
        this.moveScene(cmd.id, Number(cmd.dir));
        break;
      case 'entity_move':
        this.moveEntity(cmd.key, Number(cmd.dir));
        break;
      case 'advice_run':
        await this.advisor.run(cmd.lang === 'en' ? 'en' : 'no', cmd.consent === true);
        break;
      case 'auto_save':
        this.requireEdit();
        this.saveAutomation(cmd.automation);
        break;
      case 'auto_delete':
        this.requireEdit();
        this.deleteAutomation(cmd.id);
        break;
      case 'auto_toggle': {
        this.requireEdit();
        const a = d.automations.find((x) => x.id === cmd.id);
        if (!a) throw new Error('Automasjonen finnes ikke');
        a.enabled = Boolean(cmd.enabled);
        if (a.enabled) this.markIfPassed(a);
        this.store.save();
        break;
      }
      case 'auto_run': {
        this.requireEdit();
        const a = d.automations.find((x) => x.id === cmd.id);
        if (!a) throw new Error('Automasjonen finnes ikke');
        await this.fire(a, 'test');
        break;
      }
      case 'prefs': {
        if (cmd.boost_minutes !== undefined) {
          const m = Number(cmd.boost_minutes);
          if (![15, 30, 60, 90, 120].includes(m) || m > d.limits.boost_max_minutes) throw new Error('Ugyldig varighet');
          d.tenant_prefs.boost_minutes = m;
        }
        this.store.save();
        break;
      }
      default:
        if (!(await this.extras.handleTenant(cmd, ctx))) throw new Error('Ukjent kommando');
    }
    this.changed();
  }

  publicAutomation(a) {
    const t = { ...a.trigger };
    if (t.entity_id) { t.entity = keyOf(t.entity_id); delete t.entity_id; }
    const action = ['dim', 'light_on', 'light_off', 'fade'].includes(a.action.type) ? { ...a.action, entities: a.action.entities.map(keyOf) }
      : a.action.type === 'set' ? { type: 'set', values: this.toKeys(a.action.values) } : a.action.type === 'heat'
      ? { type: 'set', values: this.toKeys(Object.fromEntries(this.actionEntities(a.action).map((id) => [id, a.action.value]))) }
      : { ...a.action };
    const steps = (a.steps || []).map((st) => ({ trigger: { ...st.trigger }, action: { type: 'set', values: this.toKeys(st.action.values) } }));
    return { id: a.id, name: a.name || '', enabled: a.enabled, fixed: Boolean(a.fixed), by_landlord: Boolean(a.by_landlord), trigger: t, window: a.window || null, days: a.days, action, revert_after: a.revert_after || 0, steps, presence: a.presence || null };
  }

  tenantView() {
    const d = this.data;
    const sunToday = d.sun_cache[dateKey(new Date())] || {};
    return {
      build: BUILD,
      connected: this.ha.connected,
      can_edit: d.tenant_can_edit_scenes,
      presence: { enabled: this.presenceIds().length > 0, home: this.presenceHome() },
      pairing: this.pairing.view(),
      icons: ICONS,
      revert_options: REVERT_OPTIONS,
      scenes: (() => {
        const act = this.activeSceneId();
        return this.scenes().map((s) => ({ id: s.id, name: s.name, icon: s.icon, values: this.toKeys(this.sceneValues(s)), active: s.id === act }));
      })(),
      automations: this.allAutomations().map((a) => this.publicAutomation(a)),
      sun: { sunrise: sunToday.sunrise || null, sunset: sunToday.sunset || null },
      limits: { boost_max_minutes: d.limits.boost_max_minutes, vent_allow_away: d.limits.vent_allow_away },
      prefs: { boost_minutes: Math.min(d.tenant_prefs.boost_minutes || 30, d.limits.boost_max_minutes) },
      boost_options: [15, 30, 60, 90, 120].filter((m) => m <= d.limits.boost_max_minutes),
      boost: d.boost ? { key: keyOf(d.boost.entity_id), until: d.boost.until, return_to: d.boost.return_to } : null,
      ...this.extras.tenantView(),
      advice: this.advisor.tenantView(),
      entities: this.ordered().map((e) => {
        const st = this.state(e);
        const a = st?.attributes || {};
        const base = { key: keyOf(e.entity_id), kind: e.kind, label: e.label, available: !unavailable(st), value: this.currentValue(e) };
        const okT = (t) => typeof t === 'number' && t > -30 && t < 60;
        // Egen føler (f.eks. gulvføler) for «Nå», ellers termostatens egen.
        const sensorT = e.now_sensor ? Number(this.ha.states.get(e.now_sensor)?.state) : NaN;
        const cur = okT(sensorT) ? sensorT : okT(a.current_temperature) ? a.current_temperature : null;
        if (e.kind === 'light') {
          const modes = a.supported_color_modes || [];
          base.dimmable = !(modes.length === 1 && modes[0] === 'onoff');
          base.in_all_off = e.all_off !== false;
        } else if (e.kind === 'heat') {
          [base.min, base.max] = this.tempRange(e);
          base.current = cur;
          base.heating = a.hvac_action === 'heating';
        } else if (e.kind === 'vent') {
          base.modes = this.ventModes();
          base.humidity = typeof a.current_humidity === 'number' ? a.current_humidity : this.stats.ventHumidity(e.entity_id);
          base.temperature = typeof a.current_temperature === 'number' ? a.current_temperature : null;
        } else if (e.kind === 'button') {
          base.value = null;
          base.events = buttonEvents(st);
        } else if (e.kind === 'climate') {
          [base.min, base.max] = this.tempRange(e);
          base.current = cur;
          base.modes = this.climateModes(e);
          base.fans = this.climateFans(e);
          base.action = a.hvac_action || null;
        }
        return base;
      })
    };
  }

  // ---------- utleier ----------

  adminView(extra = {}) {
    const d = this.data;
    const labels = new Map(d.entities.map((e) => [e.entity_id, e.label]));
    return {
      build: BUILD,
      entities: d.entities.map((e) => {
        const st = this.state(e);
        return { ...e, available: !unavailable(st), value: e.enabled ? this.currentValue(e) : null, friendly_name: st?.attributes?.friendly_name || e.entity_id,
          ...(e.kind === 'button' ? { events: buttonEvents(st) } : {}), ...(e.kind === 'climate' ? { modes: this.climateModes(e) } : {}), ...(e.kind === 'vent' ? { modes: this.ventModes() } : {}),
          ...(e.kind === 'light' ? { dimmable: !((st?.attributes?.supported_color_modes || []).length === 1 && st.attributes.supported_color_modes[0] === 'onoff') } : {}) };
      }),
      limits: d.limits,
      advisor: this.advisor.adminView(),
      automations: this.allAutomations().map((a) => ({ ...JSON.parse(JSON.stringify(a)), text: this.describeAutomation(a), default: Boolean(a.default) || (d.default_automations || []).some((x) => x.id === a.id) })),
      default_automation_count: (d.default_automations || []).length,
      scenes_list: this.ensureScenes().map((s) => ({ id: s.id, name: s.name })),
      revert_options: REVERT_OPTIONS,
      fade_minutes: FADE_MINUTES,
      presence: { entities: (d.presence?.entities || []).map((id) => ({ entity_id: id, name: this.ha.states.get(id)?.attributes?.friendly_name || id, state: this.ha.states.get(id)?.state ?? 'finnes ikke' })), home: this.presenceHome() },
      tenant_can_edit_scenes: d.tenant_can_edit_scenes,
      outdoor: { set: d.outdoor_sensor || '', used: this.stats.outdoorSensor() },
      stat_sensors: d.stat_sensors || [],
      stat_hidden: d.stat_hidden || [],
      stat_order: d.stat_order || [],
      pairing: { enabled: d.pairing_enabled !== false, switch: this.pairing.switchId(), set: d.pairing_switch || '' },
      scenes: this.scenes().map((s) => ({ id: s.id, name: s.name, icon: s.icon, parts: Object.keys(this.sceneValues(s)).map((id) => labels.get(id) || id) })),
      fixed_button: d.fixed_button || null,
      alerts: d.alerts,
      extras: this.extras.adminView(),
      status: {
        ha_connected: this.ha.connected,
        active_scenes: this.scenes().filter((s) => s.id === this.activeSceneId()).map((s) => s.name),
        boost: d.boost,
        last_tenant_activity: d.last_tenant_activity,
        ...extra
      }
    };
  }

  saveAdmin(body) {
    const d = this.data;
    const errors = [];
    if (Array.isArray(body.entities)) {
      const seen = new Set();
      const ents = [];
      for (const e of body.entities) {
        const id = String(e.entity_id || '');
        if (!/^(light|climate|event)\.[a-z0-9_]+$/.test(id) || seen.has(id)) { errors.push(`Ugyldig enhet: ${id}`); continue; }
        const kind = id.startsWith('light.') ? 'light' : id.startsWith('event.') ? 'button' : ['vent', 'climate'].includes(e.kind) ? e.kind : 'heat';
        seen.add(id);
        const ent = { entity_id: id, label: String(e.label || '').trim().slice(0, 40) || id, kind, enabled: e.enabled !== false };
        if (kind === 'light') {
          if (e.all_off === false) ent.all_off = false;
          const lo = Math.round(Number(e.min_pct ?? 1));
          const hi = Math.round(Number(e.max_pct ?? 100));
          if (!(lo >= 1 && lo <= 99 && hi >= 2 && hi <= 100 && hi > lo)) errors.push(`${ent.label}: laveste må være lavere enn høyeste (1–100 %)`);
          else if (lo !== 1 || hi !== 100) Object.assign(ent, { min_pct: lo, max_pct: hi });
        }
        if (kind === 'heat' || kind === 'climate') {
          const lo = Math.round(Number(e.min_temp ?? d.limits.heat_min));
          const hi = Math.round(Number(e.max_temp ?? d.limits.heat_max));
          if (!(lo >= 5 && hi <= 35 && hi > lo)) errors.push(`${ent.label}: laveste temperatur må være lavere enn høyeste (5–35°)`);
          else Object.assign(ent, { min_temp: lo, max_temp: hi });
        }
        if ((kind === 'heat' || kind === 'climate') && e.now_sensor) {
          const sid = String(e.now_sensor);
          if (/^sensor\.[a-z0-9_]+$/.test(sid)) ent.now_sensor = sid;
          else errors.push(`${ent.label}: ugyldig føler`);
        }
        ents.push(ent);
      }
      d.entities = ents;
    }
    if (body.limits) {
      const L = body.limits;
      const boost = Math.round(Number(L.boost_max_minutes));
      if ([15, 30, 60, 90, 120].includes(boost)) d.limits.boost_max_minutes = boost;
      else errors.push('Ugyldig maks tid for høy ventilasjon');
      d.limits.vent_allow_away = L.vent_allow_away !== false;
    }
    if (typeof body.tenant_can_edit_scenes === 'boolean') d.tenant_can_edit_scenes = body.tenant_can_edit_scenes;
    if (typeof body.pairing_enabled === 'boolean') d.pairing_enabled = body.pairing_enabled;
    if (Array.isArray(body.stat_sensors)) {
      d.stat_sensors = body.stat_sensors.filter((c) => /^sensor\.[a-z0-9_]+$/.test(String(c.entity_id))).slice(0, 20)
        .map((c) => ({ entity_id: c.entity_id, label: String(c.label || '').trim().slice(0, 40) }));
      this.stats.cache.clear();
    }
    if (Array.isArray(body.stat_order)) { d.stat_order = body.stat_order.map((x) => String(x).slice(0, 120)).slice(0, 60); this.stats.cache.clear(); }
    if (Array.isArray(body.stat_hidden)) { d.stat_hidden = body.stat_hidden.map((x) => String(x).slice(0, 120)).slice(0, 50); this.stats.cache.clear(); }
    if (body.outdoor_sensor !== undefined) {
      const o = String(body.outdoor_sensor || '');
      if (!o || o === 'off' || /^sensor\.[a-z0-9_]+$/.test(o)) { d.outdoor_sensor = o; this.stats.cache.clear(); }
    }
    if (body.fixed_button !== undefined) {
      const f = body.fixed_button;
      if (!f || !f.entity_id || !f.light) d.fixed_button = null;
      else {
        const n = Number(f.n);
        if (!/^event\.[a-z0-9_]+$/.test(f.entity_id) || !/^light\.[a-z0-9_]+$/.test(f.light) || !(n >= 1 && n <= 8)) errors.push('Ugyldig oppsett for fast lysknapp');
        else d.fixed_button = { entity_id: f.entity_id, n, light: f.light };
      }
    }
    if (body.alerts) {
      const svc = String(body.alerts.notify_service || '').trim();
      if (svc && !/^notify\.[a-z0-9_]+$/.test(svc)) errors.push('Varslingstjenesten må se ut som notify.mobile_app_telefon');
      else d.alerts.notify_service = svc;
      if (body.alerts.offline_hours !== undefined) {
        const h = Number(body.alerts.offline_hours);
        if ([0, 1, 2, 6, 12, 24].includes(h)) d.alerts.offline_hours = h;
      }
      if (Array.isArray(body.alerts.entities)) {
        d.alerts.entities = [...new Set(body.alerts.entities.map(String).filter((id) => /^binary_sensor\.[a-z0-9_]+$/.test(id)))];
      }
    }
    this.extras.saveInfo(body, errors);
    this.extras.saveTemplate(body, errors);
    if (body.reset_scenes === true) {
      d.scenes = null;
      d.automations = d.automations.filter((a) => a.action.type !== 'scene');
    }
    if (d.boost && !d.entities.some((e) => e.enabled && e.entity_id === d.boost.entity_id)) d.boost = null;
    this.ensureScenes();
    this.store.save();
    this.changed();
    return errors;
  }

  resetTenant() {
    const base = defaultData();
    const d = this.data;
    d.scenes = null;
    // Standard-automasjoner fra utleier legges inn igjen for neste leietaker.
    // Standardautomasjoner legges inn igjen. Hjemme/borte nullstilles ved leietakerbytte, så slike
    // automasjoner legges inn avslått til utleier har valgt ny telefon.
    d.automations = (d.default_automations || []).map((x) => JSON.parse(JSON.stringify({ ...x, enabled: !(['arrive', 'leave'].includes(x.trigger?.type) || x.presence) })));
    d.fades = [];
    d.presence = { entities: [], last: null }; // ny leietaker – utleier velger telefon på nytt
    d.auto_runs = {};
    d.auto_last = {};
    d.reverts = [];
    d.tenant_order = [];
    d.tenant_prefs = base.tenant_prefs;
    d.boost = null;
    d.last_tenant_activity = null;
    // Ta vare på forrige leietakers strøm og meldinger i et arkiv.
    if (d.readings?.length || d.reports?.length || d.checklists?.length || d.docs?.length || Object.keys(d.payments || {}).length) {
      d.archive = [...(d.archive || []), { at: new Date().toISOString(), readings: d.readings || [], reports: d.reports || [], checklists: d.checklists || [], payments: d.payments || {}, lease: d.lease ? { ...d.lease } : null, docs: d.docs || [], terminations: d.terminations || [], contracts: [...(d.contract_history || []), ...(d.contract ? [d.contract] : [])] }].slice(-10);
    }
    d.readings = [];
    d.reports = [];
    d.checklists = [];
    d.payments = {};
    d.docs = []; // forrige leietakers kontrakt ligger i arkivet
    d.terminations = [];
    d.advice_consent = null; // ny leietaker må godta selv
    d.contract = null;
    d.contract_history = [];
    if (d.contract_opts) Object.assign(d.contract_opts, { tenant_birth: '', tenant_email: '', tenant_phone: '' });
    d.lease_flags = {};
    if (d.lease) { d.lease.start = ''; d.lease.end = ''; }
    d.push_subs = []; // forrige leietakers telefoner skal ikke få varsler
    this.ensureScenes();
    this.store.save();
    this.changed();
  }

  // ---------- hendelser og tidsstyring ----------

  onState(entityId, newState, oldState) {
    if (entityId === 'sun.sun') this.recordSun();
    if (this.data.presence?.entities?.includes(entityId)) this.onPresence();
    this.pairing?.onState(entityId, newState);
    if (/permit_join$/.test(entityId)) this.changed();
    if (this.data.entities.some((e) => e.enabled && e.now_sensor === entityId)) this.changed();
    if (this.data.info?.safety?.includes(entityId)) this.changed();
    if (this.data.entities.some((e) => e.enabled && e.entity_id === entityId)) {
      this.changed();
      this.checkStateTriggers(entityId, newState, oldState);
    }
    if (this.data.alerts.entities.includes(entityId) && newState?.state === 'on' && oldState && oldState.state !== 'on' && !unavailable(oldState)) {
      this.notify(`${newState.attributes?.friendly_name || entityId} er aktiv`).catch((e) => log.warn('Varsling feilet:', e.message));
    }
  }

  // Varsel til utleier. Med inbox=true havner det alltid også i Home Assistant (bjella), i tillegg til
  // eventuell push-tjeneste, og det fyres en hendelse «hybel_varsel» som kan brukes i egne automasjoner.
  async notify(message, opts = {}) {
    const svc = this.data.alerts.notify_service;
    log.info('Varsel:', message.replace(/\n+/g, ' | '));
    const title = opts.title || 'Hybel';
    const jobs = [];
    if (svc) {
      const [domain, service] = svc.split('.');
      jobs.push(['push', svc, this.ha.callService(domain, service, { title, message })]);
    }
    if (!svc || opts.inbox) {
      // Bjella i Home Assistant viser Markdown: tekst fra leietaker får lenker/bilder/formatering nøytralisert.
      const safe = opts.untrusted
        ? message.replace(/([\\`*_{}\[\]()#+!|<>~])/g, '\\$1').replace(/https?:\/\//gi, (m) => m.replace('://', ':\u200b//'))
        : message;
      const data = { title, message: safe };
      if (opts.id) data.notification_id = `hybel_${opts.id}`;
      jobs.push(['bjella', 'persistent_notification', this.ha.callService('persistent_notification', 'create', data)]);
    }
    if (opts.event) this.ha.send({ type: 'fire_event', event_type: 'hybel_varsel', event_data: { type: opts.event, title, message } }).catch(() => {});
    const res = await Promise.allSettled(jobs.map((j) => j[2]));
    const out = res.map((r, k) => ({ channel: jobs[k][0], target: jobs[k][1], ok: r.status === 'fulfilled', error: r.status === 'rejected' ? String(r.reason?.message || r.reason) : null }));
    for (const o of out) {
      if (o.ok) log.info(`  → ${o.channel} (${o.target}): levert til Home Assistant`);
      else log.warn(`  → ${o.channel} (${o.target}) FEILET: ${o.error}`);
    }
    return out;
  }

  dismissNotice(id) {
    this.ha.callService('persistent_notification', 'dismiss', { notification_id: `hybel_${id}` }).catch(() => {});
  }

  async tick() {
    try { this.extras.tick(); } catch (err) { log.warn('Feil i jevnlig oppgave:', err.message); }
    if (!this.ha.connected) return;
    const d = this.data;
    if (d.boost && Date.now() >= d.boost.until) {
      const b = d.boost;
      d.boost = null;
      this.store.save();
      const e = this.enabled().find((x) => x.entity_id === b.entity_id);
      if (e && this.currentValue(e) === 'high') {
        log.info('Høy ventilasjon er ferdig – går tilbake til', b.return_to);
        await this.setValue(e, this.sanitize(e, b.return_to));
      }
      this.changed();
    }
    await this.runReverts();
    await this.runFades();
    await this.checkAutomations();
    this.checkOffline();
  }

  // Varsle utleier når en synlig enhet har vært uten kontakt lenge (f.eks. falt ut av Zigbee-nettet).
  checkOffline() {
    const d = this.data;
    const hours = d.alerts.offline_hours ?? 2;
    const track = d.offline || (d.offline = {});
    const now = Date.now();
    let ch = false;
    const seen = new Set();
    for (const e of this.enabled()) {
      seen.add(e.entity_id);
      const st = this.state(e);
      const down = !st || st.state === 'unavailable'; // «unknown» er normalt for knapper som ikke er trykket
      const t = track[e.entity_id];
      if (down && !t) { track[e.entity_id] = { since: now, notified: false }; ch = true; }
      else if (!down && t) {
        if (t.notified) {
          this.dismissNotice(`offline_${keyOf(e.entity_id)}`);
          this.notify(`${e.label} har fått kontakt igjen.`, { title: 'Hybel: enhet tilbake' }).catch(() => {});
        }
        delete track[e.entity_id]; ch = true;
      } else if (down && t && !t.notified && hours > 0 && now - t.since >= hours * 3600e3) {
        t.notified = true; ch = true;
        const since = new Date(t.since).toLocaleString('nb-NO', { weekday: 'long', hour: '2-digit', minute: '2-digit' });
        this.notify(`${e.label} har vært uten kontakt siden ${since}. Er det et Zigbee-lys, må det ofte kobles til på nytt (slå på strømmen, åpne for tilkobling og trykk bryteren av/på raskt).`,
          { title: 'Hybel: enhet uten kontakt', inbox: true, id: `offline_${keyOf(e.entity_id)}`, event: 'offline' }).catch(() => {});
      }
    }
    for (const id of Object.keys(track)) if (!seen.has(id)) { delete track[id]; ch = true; }
    if (ch) this.store.save();
  }

  changed() {
    if (this.updateTimer) return;
    this.updateTimer = setTimeout(() => {
      this.updateTimer = null;
      this.emit('update');
    }, 40);
  }
}

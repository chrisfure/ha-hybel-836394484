// Statistikk for inneklima: temperatur og luftfuktighet fra Home Assistants historikk,
// slått sammen til jevne tidsbøtter som er lette å tegne på mobil.
import { log } from './log.js';

const RANGES = {
  '24h': { ms: 24 * 3600e3, bucket: 15 * 60e3 },
  '7d': { ms: 7 * 24 * 3600e3, bucket: 2 * 3600e3 }
};

export class Stats {
  constructor(engine) {
    this.engine = engine;
    this.cache = new Map();
  }

  // Sensorer på samme enhet (device) som en gitt entitet, f.eks. fuktføleren i ventilasjonsaggregatet.
  async deviceSensors(entityId) {
    if (!this.reg || Date.now() - this.reg.at > 10 * 60e3) {
      try {
        const list = await this.engine.ha.send({ type: 'config/entity_registry/list' });
        const byDev = new Map();
        const devOf = new Map();
        for (const r of list) {
          if (!r.device_id) continue;
          devOf.set(r.entity_id, r.device_id);
          if (!byDev.has(r.device_id)) byDev.set(r.device_id, []);
          byDev.get(r.device_id).push(r.entity_id);
        }
        this.reg = { at: Date.now(), byDev, devOf };
      } catch {
        this.reg = { at: Date.now(), byDev: new Map(), devOf: new Map() };
      }
    }
    const dev = this.reg.devOf.get(entityId);
    return dev ? this.reg.byDev.get(dev).filter((id) => id.startsWith('sensor.')) : [];
  }

  // Synkron variant for visningen: bruker registeret hvis det er hentet (hentes ellers i bakgrunnen).
  ventHumidity(entityId) {
    if (!this.reg) { this.deviceSensors(entityId).then(() => this.engine.changed()).catch(() => {}); return null; }
    const dev = this.reg.devOf.get(entityId);
    const id = dev && this.reg.byDev.get(dev).find((x) => x.startsWith('sensor.') && this.engine.ha.states.get(x)?.attributes?.device_class === 'humidity');
    const v = id ? Number(this.engine.ha.states.get(id)?.state) : NaN;
    return Number.isFinite(v) ? Math.round(v) : null;
  }

  // Utetermometer: valgt av utleier, ellers en temperaturføler som heter noe med «ute»/«outdoor»
  // (gjennomsnitt foretrekkes, f.eks. en snitt-sensor over flere følere).
  outdoorSensor() {
    const set = this.engine.data.outdoor_sensor;
    if (set === 'off') return null;
    if (set && this.engine.ha.states.has(set)) return set;
    const cands = [];
    for (const [id, st] of this.engine.ha.states) {
      if (!id.startsWith('sensor.')) continue;
      const a = st.attributes || {};
      if (a.device_class !== 'temperature' && !['°C', '°F'].includes(a.unit_of_measurement)) continue;
      const name = `${id} ${a.friendly_name || ''}`.toLowerCase();
      if (!/(^|[^a-zæøå])(ute|utendørs|outdoor|outside)([^a-zæøå]|$)/.test(name.replace(/_/g, ' '))) continue;
      if (/deprecated|batteri|battery|ventilasjon|ventilation/.test(name)) continue;
      if (!Number.isFinite(Number(st.state))) continue;
      cands.push({ id, score: (/gjennomsnitt|snitt|average|mean/.test(name) ? 10 : 0) - name.length / 100 });
    }
    cands.sort((a, b) => b.score - a.score);
    return cands[0]?.id || null;
  }

  // Strømmåler og effektmåler for en enhet. Energitelleren kan ligge på selve enheten, eller være en
  // hjelper (Riemann-integral) som regner kWh fra enhetens effektsensor (attributtet «source»).
  async meterFor(entityId) {
    const attrs = (id) => this.engine.ha.states.get(id)?.attributes || {};
    const isEnergy = (id) => id.startsWith('sensor.') && attrs(id).device_class === 'energy' && ['kWh', 'Wh'].includes(attrs(id).unit_of_measurement);
    const devs = await this.deviceSensors(entityId);
    let power = devs.find((id) => attrs(id).device_class === 'power') || null;
    let energy = devs.find(isEnergy) || null;
    if (!energy && power) {
      for (const [id, st] of this.engine.ha.states) if (isEnergy(id) && st.attributes?.source === power) { energy = id; break; }
    }
    return { energy, power };
  }

  // Effektsensor for en valgt kWh-sensor: på samme enhet, eller kilden til en Riemann-hjelper.
  async powerFor(energyId) {
    const attrs = (id) => this.engine.ha.states.get(id)?.attributes || {};
    const src = attrs(energyId).source;
    if (src && attrs(src).device_class === 'power') return src;
    return (await this.deviceSensors(energyId)).find((id) => attrs(id).device_class === 'power') || null;
  }

  // Hvilke måleserier finnes: temperatur fra termostater/varmepumpe (egen føler hvis valgt) og ventilasjonsaggregat.
  async series(includeHidden = false) {
    const out = [];
    const energy = [];
    const d = this.engine.data;
    for (const e of this.engine.enabled()) {
      if (e.kind === 'heat' || e.kind === 'climate') {
        // Strømmåling på samme enhet (f.eks. termostat eller panelovn med energimåler).
        const { energy: en, power: pw } = await this.meterFor(e.entity_id);
        if (en && !(d.stat_sensors || []).some((c) => c.entity_id === en)) {
          energy.push({ id: `e-${e.entity_id}`, label: e.label, sub: 'Strømforbruk', unit: 'kWh', type: 'energy', entity_id: en, power: pw || null });
        }
        if (e.now_sensor) out.push({ id: `t-${e.entity_id}`, label: e.label, sub: 'Temperatur', unit: '°', type: 'temp', entity_id: e.now_sensor, attr: null });
        else out.push({ id: `t-${e.entity_id}`, label: e.label, sub: 'Temperatur', unit: '°', type: 'temp', entity_id: e.entity_id, attr: 'current_temperature' });
      } else if (e.kind === 'vent') {
        const a = this.engine.ha.states.get(e.entity_id)?.attributes || {};
        if (typeof a.current_humidity === 'number') out.push({ id: `h-${e.entity_id}`, label: 'Luftfuktighet', sub: e.label, unit: '%', type: 'hum', entity_id: e.entity_id, attr: 'current_humidity' });
        else {
          // Ventilasjonen har ofte fuktføleren som egen sensor på samme enhet.
          const hum = (await this.deviceSensors(e.entity_id)).find((id) => this.engine.ha.states.get(id)?.attributes?.device_class === 'humidity');
          if (hum) out.push({ id: `h-${e.entity_id}`, label: 'Luftfuktighet', sub: e.label, unit: '%', type: 'hum', entity_id: hum, attr: null });
        }
        if (typeof a.current_temperature === 'number') out.push({ id: `v-${e.entity_id}`, label: 'Inneluft', sub: `${e.label} · temperatur`, unit: '°', type: 'temp', entity_id: e.entity_id, attr: 'current_temperature' });
      }
    }
    const ute = this.outdoorSensor();
    if (ute) out.push({ id: 'ute', label: 'Ute', sub: 'Utetemperatur', unit: '°', type: 'out', entity_id: ute, attr: null });
    // Egne sensorer valgt av utleier.
    for (const c of d.stat_sensors || []) {
      const st = this.engine.ha.states.get(c.entity_id);
      if (!st) continue;
      const a = st.attributes || {};
      if (a.device_class === 'energy' && ['kWh', 'Wh'].includes(a.unit_of_measurement)) {
        energy.push({ id: `c-${c.entity_id}`, label: c.label || a.friendly_name || c.entity_id, sub: 'Strømforbruk', unit: 'kWh', type: 'energy', entity_id: c.entity_id, power: await this.powerFor(c.entity_id), custom: true });
        continue;
      }
      const type = a.device_class === 'temperature' || ['°C', '°F'].includes(a.unit_of_measurement) ? 'temp' : a.device_class === 'humidity' ? 'hum' : 'other';
      const unit = type === 'temp' ? '°' : type === 'hum' ? '%' : a.unit_of_measurement || '';
      out.push({ id: `c-${c.entity_id}`, label: c.label || a.friendly_name || c.entity_id, sub: a.friendly_name && c.label && c.label !== a.friendly_name ? a.friendly_name : type === 'temp' ? 'Temperatur' : type === 'hum' ? 'Luftfuktighet' : '', unit, type, entity_id: c.entity_id, attr: null, custom: true });
    }
    // Sammenlagt strømforbruk for alt som har strømmåler (først, så resten kan sees i perspektiv).
    if (energy.length > 1) out.push({ id: 'e-total', label: 'Alt sammenlagt', sub: 'Strømforbruk', unit: 'kWh', type: 'energy', total: true });
    out.push(...energy);
    // Rekkefølge valgt av utleier; nye målinger havner sist.
    const order = d.stat_order || [];
    const firstEnergy = Math.min(...out.filter((x) => x.type === 'energy' && !x.total).map((x) => { const i = order.indexOf(x.id); return i < 0 ? 1000 : i; }), 1000);
    // Totalen havner foran de andre strømmålerne til utleier har flyttet den selv.
    const pos = (id) => { const i = order.indexOf(id); return i >= 0 ? i : id === 'e-total' ? firstEnergy - 0.5 : 1000; };
    out.forEach((x, i) => { x._n = i; });
    out.sort((a, b) => pos(a.id) - pos(b.id) || a._n - b._n);
    const hidden = new Set(d.stat_hidden || []);
    return includeHidden ? out.map((x) => ({ ...x, hidden: hidden.has(x.id) })) : out.filter((x) => !hidden.has(x.id));
  }

  async get(range = '24h') {
    const R = RANGES[range] || RANGES['24h'];
    const key = `${range}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < 120e3) return hit.data;
    const all = await this.series();
    const defs = all.filter((x) => x.type !== 'energy');
    const edefs = all.filter((x) => x.type === 'energy');
    const end = Date.now();
    const start = end - R.ms;
    let hist = {};
    if (defs.length) {
      try {
        hist = await this.engine.ha.send({
          type: 'history/history_during_period',
          start_time: new Date(start).toISOString(),
          end_time: new Date(end).toISOString(),
          entity_ids: [...new Set(defs.map((d) => d.entity_id))],
          minimal_response: false,
          no_attributes: false,
          significant_changes_only: false
        });
      } catch (err) {
        log.warn('Kunne ikke hente historikk:', err.message);
        throw new Error('Fikk ikke hentet historikk fra Home Assistant');
      }
    }
    const n = Math.ceil(R.ms / R.bucket);
    const series = defs.map((d) => {
      const rows = hist[d.entity_id] || [];
      // Rådata: [tid, verdi]
      const raw = [];
      let lastAttrs = null;
      for (const r of rows) {
        const t = (r.lu ?? r.lc ?? 0) * 1000 || Date.parse(r.last_updated || r.last_changed);
        if (r.a) lastAttrs = r.a;
        const v = d.attr ? Number((r.a || lastAttrs || {})[d.attr]) : Number(r.s ?? r.state);
        if (!Number.isFinite(v)) continue;
        if ((d.type === 'temp' || d.type === 'out') && (v < -50 || v > 60)) continue;
        if (d.type === 'other' && Math.abs(v) > 1e7) continue;
        if (d.type === 'hum' && (v < 0 || v > 100)) continue;
        raw.push([t, v]);
      }
      raw.sort((a, b) => a[0] - b[0]);
      // Tidsvektet snitt per bøtte, med siste kjente verdi videreført.
      const pts = [];
      let i = 0;
      let carry = null;
      while (i < raw.length && raw[i][0] < start) carry = raw[i++][1];
      for (let b = 0; b < n; b++) {
        const b0 = start + b * R.bucket;
        const b1 = Math.min(end, b0 + R.bucket);
        let sum = 0, w = 0, t = b0, v = carry;
        while (i < raw.length && raw[i][0] < b1) {
          if (v !== null) { sum += v * (raw[i][0] - t); w += raw[i][0] - t; }
          t = raw[i][0];
          v = raw[i][1];
          i++;
        }
        if (v !== null) { sum += v * (b1 - t); w += b1 - t; }
        carry = v;
        pts.push(w > 0 ? Math.round((sum / w) * 10) / 10 : null);
      }
      const vals = raw.filter(([t]) => t >= start).map(([, v]) => v);
      const st = this.engine.ha.states.get(d.entity_id);
      const nowV = d.attr ? Number(st?.attributes?.[d.attr]) : Number(st?.state);
      const valid = pts.filter((p) => p !== null);
      return {
        id: d.id, label: d.label, sub: d.sub, unit: d.unit, type: d.type,
        now: Number.isFinite(nowV) ? Math.round(nowV * 10) / 10 : null,
        min: vals.length ? Math.min(...vals) : null,
        max: vals.length ? Math.max(...vals) : null,
        avg: valid.length ? Math.round((valid.reduce((a, b) => a + b, 0) / valid.length) * 10) / 10 : null,
        points: pts
      };
    });
    const parts = edefs.filter((x) => !x.total);
    let energy = parts.length ? await this.energy(parts, range) : [];
    // Totalen regnes av alle målerne (også dem utleier har skjult), så den alltid viser hele forbruket.
    if (edefs.some((x) => x.total)) {
      const allParts = (await this.series(true)).filter((x) => x.type === 'energy' && !x.total);
      const hiddenParts = allParts.filter((x) => !parts.some((p) => p.id === x.id));
      const extra = hiddenParts.length ? await this.energy(hiddenParts, range) : [];
      const every = [...energy, ...extra];
      const round = (x) => Math.round(x * 100) / 100;
      const pts = every[0].times.map((_, i) => round(every.reduce((a, en) => a + en.points[i], 0)));
      const pws = every.map((en) => en.power).filter((v) => v != null);
      const tot = { id: 'e-total', label: 'Alt sammenlagt', sub: 'Strømforbruk', unit: 'kWh', type: 'energy', total: true,
        times: every[0].times, points: pts, total: round(pts.reduce((a, b) => a + b, 0)), since: null,
        power: pws.length ? Math.round(pws.reduce((a, b) => a + b, 0)) : null,
        parts: every.map((en) => ({ id: en.id, label: en.label, points: en.points, total: en.total, power: en.power })) };
      const order = edefs.map((x) => x.id);
      energy = [...energy, tot].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    }
    const data = { range, start, end, bucket: R.bucket, series, energy, price: this.engine.data.electricity?.price_per_kwh ?? null };
    this.cache.set(key, { at: Date.now(), data });
    return data;
  }

  // Strømforbruk per time (døgn) eller per dag (uke) fra en kWh-teller (total_increasing).
  async energy(defs, range) {
    const now = new Date();
    const times = [];
    if (range === '7d') {
      for (let k = 6; k >= 0; k--) times.push(new Date(now.getFullYear(), now.getMonth(), now.getDate() - k).getTime());
    } else {
      const h0 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours()).getTime();
      for (let k = 23; k >= 0; k--) times.push(h0 - k * 3600e3);
    }
    const from = times[0] - 12 * 3600e3;
    let hist = {};
    try {
      hist = await this.engine.ha.send({
        type: 'history/history_during_period',
        start_time: new Date(from).toISOString(),
        end_time: now.toISOString(),
        entity_ids: [...new Set(defs.map((d) => d.entity_id))],
        minimal_response: true,
        no_attributes: true,
        significant_changes_only: false
      });
    } catch (err) {
      log.warn('Kunne ikke hente strømhistorikk:', err.message);
    }
    const bucketOf = (t) => {
      if (t < times[0]) return -1;
      let b = times.length - 1;
      while (b > 0 && times[b] > t) b--;
      return b;
    };
    return defs.map((d) => {
      const unit = this.engine.ha.states.get(d.entity_id)?.attributes?.unit_of_measurement;
      const k = unit === 'Wh' ? 1 / 1000 : 1;
      const rows = (hist[d.entity_id] || [])
        .map((r) => [(r.lu ?? r.lc ?? 0) * 1000 || Date.parse(r.last_updated || r.last_changed), Number(r.s ?? r.state) * k])
        .filter(([, v]) => Number.isFinite(v))
        .sort((a, b) => a[0] - b[0]);
      const pts = times.map(() => 0);
      let prev = null;
      for (const [t, v] of rows) {
        if (prev !== null) {
          let delta = v - prev;
          if (delta < 0) delta = v < prev * 0.5 ? v : 0; // nullstilt teller
          if (delta > 50) delta = 0; // urimelig hopp
          const b = bucketOf(t);
          if (b >= 0) pts[b] += delta;
        }
        prev = v;
      }
      const round = (x) => Math.round(x * 100) / 100;
      const pw = d.power ? Number(this.engine.ha.states.get(d.power)?.state) : NaN;
      return {
        id: d.id, label: d.label, sub: d.sub, unit: 'kWh', type: 'energy',
        times, points: pts.map(round), total: round(pts.reduce((a, b) => a + b, 0)), since: rows.length ? rows[0][0] : null,
        power: Number.isFinite(pw) ? Math.round(pw) : null,
        meter: Number(this.engine.ha.states.get(d.entity_id)?.state) * k || null
      };
    });
  }
}

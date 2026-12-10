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

  // Tidsvindu for et utvalg: døgn (siste 24 t), uke, måned (30 dager) eller én bestemt dag (YYYY-MM-DD).
  window(range, date) {
    const now = new Date();
    const mid = (y, m, d, h = 0) => new Date(y, m, d, h).getTime();
    if (range === 'day') {
      const [y, m, d] = date.split('-').map(Number);
      const start = mid(y, m - 1, d);
      const etimes = Array.from({ length: 24 }, (_, h) => mid(y, m - 1, d, h));
      const end = Math.min(mid(y, m - 1, d + 1), now.getTime());
      // Historikk finnes bare noen dager bakover; eldre dager hentes fra langtidsstatistikken.
      const recent = now.getTime() - start < 9 * 86400e3;
      return { start, end, bucket: 3600e3, n: 24, etimes, recent, period: 'hour' };
    }
    if (range === '30d') {
      const etimes = Array.from({ length: 30 }, (_, k) => mid(now.getFullYear(), now.getMonth(), now.getDate() - 29 + k));
      return { start: etimes[0], end: now.getTime(), bucket: 86400e3, n: 30, etimes, recent: false, period: 'day' };
    }
    const R = RANGES[range] || RANGES['24h'];
    const end = now.getTime();
    const etimes = [];
    if (range === '7d') for (let k = 6; k >= 0; k--) etimes.push(mid(now.getFullYear(), now.getMonth(), now.getDate() - k));
    else { const h0 = mid(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours()); for (let k = 23; k >= 0; k--) etimes.push(h0 - k * 3600e3); }
    return { start: end - R.ms, end, bucket: R.bucket, n: Math.ceil(R.ms / R.bucket), etimes, recent: true };
  }

  async get(range = '24h', date = null) {
    if (range === 'day') {
      const today = new Date();
      const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)) || Number.isNaN(Date.parse(date)) || date > iso) throw new Error('Ugyldig dato');
      if (Date.now() - Date.parse(date) > 400 * 86400e3) throw new Error('Velg en dag det siste året');
    } else if (!['24h', '7d', '30d'].includes(range)) range = '24h';
    const key = `${range}:${date || ''}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < 120e3) return hit.data;
    const all = await this.series();
    const W = this.window(range, date);
    const { start, end, bucket, n } = W;
    let defs = all.filter((x) => x.type !== 'energy');
    const edefs = all.filter((x) => x.type === 'energy');
    let series;
    if (W.recent) series = await this.lineHistory(defs, start, end, bucket, n);
    else {
      // Langtidsstatistikk finnes bare for sensorer (ikke attributter på termostater o.l.).
      defs = defs.filter((x) => x.entity_id?.startsWith('sensor.') && !x.attr);
      series = await this.lineStats(defs, W);
    }
    const parts = edefs.filter((x) => !x.total);
    let energy = parts.length ? await this.energy(parts, W) : [];
    // Totalen regnes av alle målerne (også dem utleier har skjult), så den alltid viser hele forbruket.
    if (edefs.some((x) => x.total)) {
      const allParts = (await this.series(true)).filter((x) => x.type === 'energy' && !x.total);
      const hiddenParts = allParts.filter((x) => !parts.some((p) => p.id === x.id));
      const extra = hiddenParts.length ? await this.energy(hiddenParts, W) : [];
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
    const data = { range, date: range === 'day' ? date : null, start, end, bucket, series, energy, price: this.engine.data.electricity?.price_per_kwh ?? null };
    this.cache.set(key, { at: Date.now(), data });
    return data;
  }

  // Temperatur/fukt fra historikken: tidsvektet snitt per bøtte.
  async lineHistory(defs, start, end, bucket, n) {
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
    return defs.map((d) => {
      const rows = hist[d.entity_id] || [];
      const raw = [];
      let lastAttrs = null;
      for (const r of rows) {
        const t = (r.lu ?? r.lc ?? 0) * 1000 || Date.parse(r.last_updated || r.last_changed);
        if (r.a) lastAttrs = r.a;
        const v = d.attr ? Number((r.a || lastAttrs || {})[d.attr]) : Number(r.s ?? r.state);
        if (!this.validValue(d, v)) continue;
        raw.push([t, v]);
      }
      raw.sort((x, y) => x[0] - y[0]);
      const pts = [];
      let i = 0;
      let carry = null;
      while (i < raw.length && raw[i][0] < start) carry = raw[i++][1];
      for (let k = 0; k < n; k++) {
        const b0 = start + k * bucket;
        if (b0 >= end) { pts.push(null); continue; }
        const b1 = Math.min(end, b0 + bucket);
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
      const vals = raw.filter(([t]) => t >= start && t < end).map(([, v]) => v);
      return this.lineOut(d, pts, vals.length ? Math.min(...vals) : null, vals.length ? Math.max(...vals) : null);
    });
  }

  validValue(d, v) {
    if (!Number.isFinite(v)) return false;
    if ((d.type === 'temp' || d.type === 'out') && (v < -50 || v > 60)) return false;
    if (d.type === 'other' && Math.abs(v) > 1e7) return false;
    if (d.type === 'hum' && (v < 0 || v > 100)) return false;
    return true;
  }

  lineOut(d, pts, min, max) {
    const st = this.engine.ha.states.get(d.entity_id);
    const nowV = d.attr ? Number(st?.attributes?.[d.attr]) : Number(st?.state);
    const valid = pts.filter((p) => p !== null);
    return {
      id: d.id, label: d.label, sub: d.sub, unit: d.unit, type: d.type,
      now: Number.isFinite(nowV) ? Math.round(nowV * 10) / 10 : null,
      min, max,
      avg: valid.length ? Math.round((valid.reduce((a, b) => a + b, 0) / valid.length) * 10) / 10 : null,
      points: pts
    };
  }

  // Langtidsstatistikk fra Home Assistant (snitt/min/maks per time eller dag).
  async statsRows(ids, start, end, period, types) {
    if (!ids.length) return {};
    try {
      return await this.engine.ha.send({
        type: 'recorder/statistics_during_period',
        start_time: new Date(start).toISOString(),
        end_time: new Date(end).toISOString(),
        statistic_ids: [...new Set(ids)],
        period,
        types,
        units: { energy: 'kWh' }
      }) || {};
    } catch (err) {
      log.warn('Kunne ikke hente langtidsstatistikk:', err.message);
      return {};
    }
  }

  static bucketIndex(times, t) {
    if (t < times[0] - 60e3) return -1;
    let b = times.length - 1;
    while (b > 0 && times[b] > t + 60e3) b--;
    return b;
  }

  async lineStats(defs, W) {
    const rows = await this.statsRows(defs.map((d) => d.entity_id), W.start, W.end, W.period, ['mean', 'min', 'max']);
    const out = [];
    for (const d of defs) {
      const list = rows[d.entity_id] || [];
      if (!list.length) continue;
      const pts = W.etimes.map(() => null);
      let mn = null, mx = null;
      for (const r of list) {
        const t = typeof r.start === 'number' ? r.start : Date.parse(r.start);
        const b = Stats.bucketIndex(W.etimes, t);
        if (b < 0 || !this.validValue(d, Number(r.mean))) continue;
        pts[b] = Math.round(Number(r.mean) * 10) / 10;
        if (this.validValue(d, Number(r.min))) mn = mn === null ? Number(r.min) : Math.min(mn, Number(r.min));
        if (this.validValue(d, Number(r.max))) mx = mx === null ? Number(r.max) : Math.max(mx, Number(r.max));
      }
      out.push(this.lineOut(d, pts, mn, mx));
    }
    return out;
  }

  // Strømforbruk per bøtte (time eller dag). Nylige perioder regnes fra historikken (med inneværende
  // time), eldre fra langtidsstatistikken. For måned brukes statistikk, og dagen i dag fra historikken.
  async energy(defs, W) {
    if (W.recent) return this.energyHistory(defs, W.etimes, W.end);
    const res = await this.energyStats(defs, W.etimes, W.period, W.end);
    // Målere uten langtidsstatistikk: regn fra historikken i stedet (kan mangle eldre data).
    const missing = defs.filter((d, i) => !res[i].has);
    const hist = missing.length ? await this.energyHistory(missing, W.etimes, W.end) : [];
    let out = res.map((r, i) => (r.has ? r.en : hist[missing.indexOf(defs[i])]));
    if (W.period === 'day') {
      const t0 = W.etimes[W.etimes.length - 1];
      const today = await this.energyHistory(defs, [t0], W.end);
      out = out.map((en, i) => {
        if (missing.includes(defs[i])) return en;
        const points = [...en.points.slice(0, -1), today[i].points[0]];
        return { ...en, points, total: Math.round(points.reduce((a, b) => a + b, 0) * 100) / 100 };
      });
    }
    return out;
  }

  energyOut(d, times, pts, since) {
    const unit = this.engine.ha.states.get(d.entity_id)?.attributes?.unit_of_measurement;
    const k = unit === 'Wh' ? 1 / 1000 : 1;
    const round = (x) => Math.round(x * 100) / 100;
    const pw = d.power ? Number(this.engine.ha.states.get(d.power)?.state) : NaN;
    return {
      id: d.id, label: d.label, sub: d.sub, unit: 'kWh', type: 'energy',
      times, points: pts.map(round), total: round(pts.reduce((a, b) => a + b, 0)), since,
      power: Number.isFinite(pw) ? Math.round(pw) : null,
      meter: Number(this.engine.ha.states.get(d.entity_id)?.state) * k || null
    };
  }

  async energyStats(defs, times, period, end) {
    const rows = await this.statsRows(defs.map((d) => d.entity_id), times[0], end, period, ['change']);
    return defs.map((d) => {
      const list = rows[d.entity_id] || [];
      const pts = times.map(() => 0);
      for (const r of list) {
        const t = typeof r.start === 'number' ? r.start : Date.parse(r.start);
        const b = Stats.bucketIndex(times, t);
        const v = Number(r.change);
        if (b >= 0 && Number.isFinite(v) && v >= 0 && v < 500) pts[b] += v;
      }
      return { has: list.length > 0, en: this.energyOut(d, times, pts, null) };
    });
  }

  // Strømforbruk fra kWh-tellerens historikk (total_increasing).
  async energyHistory(defs, times, end) {
    const from = times[0] - 12 * 3600e3;
    let hist = {};
    try {
      hist = await this.engine.ha.send({
        type: 'history/history_during_period',
        start_time: new Date(from).toISOString(),
        end_time: new Date(end).toISOString(),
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
        .filter(([t, v]) => Number.isFinite(v) && t <= end)
        .sort((x, y) => x[0] - y[0]);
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
      return this.energyOut(d, times, pts, rows.length ? rows[0][0] : null);
    });
  }
}

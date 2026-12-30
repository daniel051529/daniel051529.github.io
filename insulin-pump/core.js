// 胰島素幫浦控制核心（模擬器）。劑量演算法依 Sommerville《Software Engineering》胰島素幫浦範例。
(function (root) {
  'use strict';

  const DEFAULTS = { safeMin: 6, safeMax: 14, maxSingle: 4, maxDaily: 25, minDose: 1, capacity: 100 };
  const SENSOR_MIN = 1, SENSOR_MAX = 35;
  const HARD_LIMITS = { maxSingle: 5, maxDaily: 50 };

  function checksum(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }

  class PumpController {
    constructor(cfg, pin) {
      this.cfg = Object.assign({}, DEFAULTS, cfg || {});
      this.readings = [];
      this.dailyDose = 0;
      this.reservoir = this.cfg.capacity;
      this.status = 'RUNNING';
      this.tick = 0;
      this.log = [];
      this.pinSum = checksum('pump:' + (pin || '1234'));
      this.failedPins = 0;
      this.locked = false;
      this._log('INIT', { cfg: this.cfg });
    }

    _log(type, data) {
      const prev = this.log.length ? this.log[this.log.length - 1].sum : '00000000';
      const entry = { n: this.log.length, t: this.tick, type: type, data: data };
      entry.sum = checksum(prev + JSON.stringify(entry));
      this.log.push(entry);
    }

    verifyLog() {
      let prev = '00000000';
      for (let i = 0; i < this.log.length; i++) {
        const e = this.log[i];
        const body = { n: e.n, t: e.t, type: e.type, data: e.data };
        if (e.n !== i || checksum(prev + JSON.stringify(body)) !== e.sum) return { ok: false, brokenAt: i };
        prev = e.sum;
      }
      return { ok: true, brokenAt: -1 };
    }

    // 課本演算法：依最近三次讀數 r0, r1, r2 計算劑量
    computeDose(r0, r1, r2) {
      const c = this.cfg;
      if (r2 < c.safeMin) return { dose: 0, rule: '血糖過低：不注射並發出警報' };
      const rising = r2 > r1;
      if (r2 <= c.safeMax) {
        if (!rising) return { dose: 0, rule: '安全範圍內，血糖持平或下降：不注射' };
        if ((r2 - r1) < (r1 - r0)) return { dose: 0, rule: '安全範圍內，上升速度趨緩：不注射' };
        let d = Math.round((r2 - r1) / 4);
        if (d === 0) d = c.minDose;
        return { dose: d, rule: '安全範圍內，上升速度持平或加快：注射 (r2−r1)/4，至少最小劑量' };
      }
      if (rising) {
        let d = Math.round((r2 - r1) / 4);
        if (d === 0) d = c.minDose;
        return { dose: d, rule: '血糖過高且上升中：注射 (r2−r1)/4，至少最小劑量' };
      }
      if (r2 === r1) return { dose: c.minDose, rule: '血糖過高且持平：注射最小劑量' };
      if ((r1 - r2) > (r0 - r1)) return { dose: 0, rule: '血糖過高但下降速度加快：不注射' };
      return { dose: c.minDose, rule: '血糖過高，下降速度趨緩：注射最小劑量' };
    }

    step(reading, hw) {
      hw = Object.assign({ sensorOk: true, pumpOk: true, batteryOk: true, needleOk: true }, hw || {});
      this.tick++;
      const alarms = [];
      let dose = 0, rule = '';

      if (!hw.batteryOk) {
        this.status = 'ERROR'; alarms.push('電量不足：停止注射'); rule = '硬體自我檢測失敗';
      } else if (!hw.sensorOk || typeof reading !== 'number' || !Number.isFinite(reading) || reading < SENSOR_MIN || reading > SENSOR_MAX) {
        this.status = 'ERROR'; alarms.push('感測器異常：讀數無效，停止注射'); rule = '讀數無效，不採用';
      } else if (!hw.pumpOk) {
        this.status = 'ERROR'; alarms.push('幫浦故障：停止注射'); rule = '硬體自我檢測失敗';
      } else if (!hw.needleOk) {
        this.status = 'ERROR'; alarms.push('針頭未接妥：停止注射'); rule = '硬體自我檢測失敗';
      } else {
        this.status = 'RUNNING';
        this.readings.push(reading);
        if (this.readings.length > 3) this.readings.shift();
        if (this.readings.length < 3) {
          rule = '讀數不足三筆，先收集資料';
        } else {
          const r = this.computeDose(this.readings[0], this.readings[1], this.readings[2]);
          dose = r.dose; rule = r.rule;
          if (reading < this.cfg.safeMin) { this.status = 'WARNING'; alarms.push('低血糖警報'); }
          if (dose > this.cfg.maxSingle) { dose = this.cfg.maxSingle; alarms.push('超過單次上限，已限制為 ' + this.cfg.maxSingle); }
          const remain = this.cfg.maxDaily - this.dailyDose;
          if (dose > remain) { dose = remain; this.status = 'WARNING'; alarms.push('已達每日劑量上限'); }
          if (dose > this.reservoir) { dose = this.reservoir; }
          this.dailyDose += dose;
          this.reservoir -= dose;
          if (this.reservoir === 0) { this.status = 'ERROR'; alarms.push('藥劑已用完'); }
          else if (this.reservoir < this.cfg.maxSingle) { this.status = 'WARNING'; alarms.push('藥劑存量過低'); }
        }
      }
      const out = { tick: this.tick, reading: reading, dose: dose, rule: rule, alarms: alarms, status: this.status,
        dailyDose: this.dailyDose, reservoir: this.reservoir };
      this._log('STEP', { reading: reading, dose: dose, status: this.status, alarms: alarms });
      return out;
    }

    newDay() { this.dailyDose = 0; this._log('NEWDAY', {}); }
    refill() { this.reservoir = this.cfg.capacity; this._log('REFILL', {}); }

    updateConfig(pin, patch) {
      if (this.locked) { this._log('CONFIG_DENIED', { why: 'locked' }); return { ok: false, error: '已鎖定：PIN 連續錯誤三次' }; }
      if (checksum('pump:' + pin) !== this.pinSum) {
        this.failedPins++;
        if (this.failedPins >= 3) this.locked = true;
        this._log('CONFIG_DENIED', { why: 'bad-pin', failed: this.failedPins });
        return { ok: false, error: this.locked ? '已鎖定：PIN 連續錯誤三次' : 'PIN 錯誤（第 ' + this.failedPins + ' 次）' };
      }
      this.failedPins = 0;
      const next = Object.assign({}, this.cfg);
      for (const k of Object.keys(patch || {})) {
        if (!(k in DEFAULTS)) { this._log('CONFIG_DENIED', { why: 'unknown-field' }); return { ok: false, error: '不允許的設定欄位：' + k }; }
        next[k] = patch[k];
      }
      const err = PumpController.validateConfig(next);
      if (err) { this._log('CONFIG_DENIED', { why: err }); return { ok: false, error: err }; }
      this.cfg = next;
      this._log('CONFIG', { cfg: next });
      return { ok: true };
    }

    static validateConfig(c) {
      for (const k of Object.keys(DEFAULTS)) {
        if (typeof c[k] !== 'number' || !Number.isFinite(c[k]) || c[k] <= 0) return '設定值必須是大於 0 的數字：' + k;
      }
      for (const k of ['maxSingle', 'maxDaily', 'minDose', 'capacity']) {
        if (!Number.isInteger(c[k])) return '劑量相關設定必須是整數：' + k;
      }
      if (c.safeMin < SENSOR_MIN || c.safeMax > SENSOR_MAX) return '安全範圍必須落在感測器範圍 ' + SENSOR_MIN + '–' + SENSOR_MAX + ' 內';
      if (c.safeMin >= c.safeMax) return '安全下限必須小於安全上限';
      if (c.maxSingle > HARD_LIMITS.maxSingle) return '單次上限不可超過 ' + HARD_LIMITS.maxSingle;
      if (c.maxDaily > HARD_LIMITS.maxDaily) return '每日上限不可超過 ' + HARD_LIMITS.maxDaily;
      if (c.minDose > c.maxSingle) return '最小劑量不可大於單次上限';
      return null;
    }

    serialize() {
      return JSON.parse(JSON.stringify({ cfg: this.cfg, readings: this.readings, dailyDose: this.dailyDose, reservoir: this.reservoir,
        status: this.status, tick: this.tick, log: this.log, pinSum: this.pinSum, failedPins: this.failedPins, locked: this.locked }));
    }
    static restore(s) {
      const p = new PumpController();
      Object.assign(p, s);
      return p;
    }
  }

  const api = { PumpController: PumpController, DEFAULTS: DEFAULTS, SENSOR_MIN: SENSOR_MIN, SENSOR_MAX: SENSOR_MAX, HARD_LIMITS: HARD_LIMITS, checksum: checksum };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Pump = api;
})(typeof self !== 'undefined' ? self : this);

const LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const SCAN_INTERVAL_MS = 5 * 60 * 1000;
const SETTLE_MS = 60 * 1000;
const RESUME_MS = 30 * 1000;
const COUNTER_WINDOW_MS = 60 * 1000;
const END_STATES = new Set(['charger_end', 'charger_finish', 'charger_finished']);

async function readLogs(getDeviceLogs, deviceId, code, startTime, endTime) {
  const entries = [];
  let through = endTime;
  for (let page = 0; page < 20; page++) {
    const { result } = await getDeviceLogs(deviceId, { code, startTime, endTime: through });
    if (!Array.isArray(result?.logs)) throw new Error('Histórico Tuya sem lista de eventos.');
    let oldest = Infinity;
    for (const entry of result.logs) {
      const time = Number(entry.event_time);
      if (Number.isFinite(time) && time >= startTime && time <= through) {
        entries.push({ time, value: entry.value });
        oldest = Math.min(oldest, time);
      }
    }
    if (!result.has_next || oldest === startTime) return entries.sort((a, b) => a.time - b.time);
    if (!Number.isFinite(oldest)) break;
    // The legacy endpoint can repeat the first page when sent its cursor.
    through = oldest - 1;
  }
  throw new Error('Histórico Tuya com paginação incompleta.');
}

function chargingPeriods(entries, through) {
  const periods = [];
  let current = null;
  for (const { time, value } of entries) {
    if (value === 'charger_charging') {
      if (current?.end && time - current.end > RESUME_MS) {
        periods.push({ ...current, nextStart: time });
        current = null;
      }
      current ??= { start: time };
      delete current.end;
    } else if (current && (value === 'charger_free' || value === 'charger_insert')) {
      periods.push({ ...current, end: current.end ?? time });
      current = null;
    } else if (current && END_STATES.has(value)) {
      current.end ??= time;
    }
  }
  if (current?.end && current.end <= through - SETTLE_MS) {
    periods.push(current);
    current = null;
  }
  const settled = periods.filter(({ start, end }) => end > start && end <= through - SETTLE_MS);
  const unsettled = periods.find(({ end }) => end > through - SETTLE_MS);
  return { periods: settled, ongoingFrom: unsettled?.start ?? current?.start ?? null };
}

function counterEntries(entries) {
  return entries.flatMap(({ time, value }) => {
    const raw = value == null || value === '' ? NaN : Number(value);
    return Number.isSafeInteger(raw) && raw >= 0 ? [{ time, raw }] : [];
  });
}

async function readPeriod(getDeviceLogs, deviceId, period, nextStart) {
  const { start, end } = period;
  const last = Math.min(end + COUNTER_WINDOW_MS, (nextStart ?? Infinity) - 1);
  const [initial, final] = await Promise.all([
    readLogs(getDeviceLogs, deviceId, 'forward_energy_total', start - COUNTER_WINDOW_MS, start),
    readLogs(getDeviceLogs, deviceId, 'forward_energy_total', Math.max(start, end - COUNTER_WINDOW_MS), last),
  ]);
  const first = counterEntries(initial).at(-1);
  const endSamples = counterEntries(final);
  const beforeEnd = endSamples.filter(({ time }) => time <= end).at(-1);
  const afterEnd = endSamples.find(({ time }) => time >= end);
  const lastTotal = afterEnd ?? beforeEnd;
  if (!first || !lastTotal) return null;
  const counterReset = [first, ...endSamples.filter(({ time }) => time <= lastTotal.time)]
    .some(({ raw }, index, readings) => index > 0 && raw < readings[index - 1].raw);
  if (counterReset || lastTotal.raw <= first.raw) return null;

  const energyRaw = lastTotal.raw - first.raw;
  const onceLogs = await readLogs(getDeviceLogs, deviceId, 'charge_energy_once',
    Math.max(start, end - 10000), Math.min(last, end + 10000)).catch(error => {
    if (error.code === '40000308') return [];
    throw error;
  });
  const once = counterEntries(onceLogs)
    .find(({ raw }) => raw === energyRaw);
  return {
    startTime: new Date(start), endTime: new Date(end),
    startKwh: first.raw / 100, endKwh: lastTotal.raw / 100,
    energyKwh: energyRaw / 100, onceKwh: once ? once.raw / 100 : null,
  };
}

function createExternalSessionHistory({ getDeviceLogs, save, clock = Date.now }) {
  const progress = new WeakMap();

  async function recover(station) {
    const now = clock();
    const state = progress.get(station) ?? { nextScanAt: 0, from: 0, handled: new Map() };
    if (now < state.nextScanAt) return;
    progress.set(station, state);
    state.nextScanAt = now + SCAN_INTERVAL_MS;
    const earliest = Math.max(now - LOOKBACK_MS, new Date(station.created_at).getTime() || 0);
    const entries = await readLogs(getDeviceLogs, station.tuya_device_id, 'work_state', Math.max(earliest, state.from), now);
    const { periods, ongoingFrom } = chargingPeriods(entries, now);
    const candidates = [];
    for (const [start, end] of state.handled) {
      if (end <= earliest) state.handled.delete(start);
    }
    let nextFrom = Math.min(ongoingFrom ?? now, now - SCAN_INTERVAL_MS);
    let inspected = 0;
    for (const [index, period] of periods.entries()) {
      if (state.handled.has(period.start)) continue;
      if (inspected >= 8) {
        nextFrom = Math.min(nextFrom, period.start);
        break;
      }
      inspected += 1;
      const nextStart = period.nextStart ?? periods[index + 1]?.start ?? ongoingFrom;
      const reading = await readPeriod(getDeviceLogs, station.tuya_device_id, period, nextStart);
      if (reading) candidates.push({ period, reading });
      else if (now - period.end < 15 * 60 * 1000) nextFrom = Math.min(nextFrom, period.start);
      else state.handled.set(period.start, period.end);
    }
    if (candidates.length) {
      await save(station, candidates.map(({ reading }) => reading));
      for (const { period } of candidates) state.handled.set(period.start, period.end);
    }
    state.from = nextFrom;
  }

  return { recover };
}

module.exports = { createExternalSessionHistory };

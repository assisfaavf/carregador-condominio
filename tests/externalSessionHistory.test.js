const test = require('node:test');
const assert = require('node:assert/strict');
const { createExternalSessionHistory } = require('../services/externalSessionHistory');
const { vehicleConnection } = require('../services/pushTelemetry');

test('recupera recargas distintas próximas com paginação e trata uma interrupção de cinco segundos como parte da mesma recarga', async () => {
  const base = Date.parse('2026-12-08T01:54:33Z');
  let now = base + 1500000;
  const events = {
    work_state: [[0, 'charger_charging'], [35, 'charger_end'], [40, 'charger_charging'], [79, 'charger_end'],
      [84, 'charger_free'], [382, 'charger_insert'], [400, 'charger_charging'], [1000, 'charger_end']],
    forward_energy_total: [[-1, 33933], [78, 33952], [80, 33952], [399, 33952], [999, 38603], [1001, 38603]],
    charge_energy_once: [[77, 19], [998, 4651]],
  };
  const scans = [];
  const writes = [];
  const recovery = createExternalSessionHistory({
    clock: () => now,
    getDeviceLogs: async (_id, { code, startTime, endTime }) => {
      scans.push({ code, endTime });
      const logs = events[code].map(([offset, value]) => ({ event_time: base + offset * 1000, value }))
        .filter(({ event_time }) => event_time >= startTime && event_time <= endTime).reverse();
      const hasNext = code === 'work_state' && logs.length > 4;
      return { result: { logs: hasNext ? logs.slice(0, 4) : logs, has_next: hasNext } };
    },
    save: async (_station, periods) => writes.push(periods),
  });
  const station = { tuya_device_id: 'charger', created_at: new Date(base - 1000000) };
  await recovery.recover(station);
  assert.ok(scans.some(({ code, endTime }) => code === 'work_state' && endTime < now));
  assert.deepEqual(writes[0].map(({ startTime, endTime, energyKwh, onceKwh }) => [
    startTime.getTime() - base, endTime.getTime() - base, energyKwh, onceKwh,
  ]), [[0, 79000, 0.19, 0.19], [400000, 1000000, 46.51, 46.51]]);

  now += 600000;
  await recovery.recover(station);
  assert.equal(writes.length, 1);
});

test('identifica o carro pelos estados do carregador novo e preserva a leitura do piloto do antigo', () => {
  assert.equal(vehicleConnection(null, 'charger_insert'), true);
  assert.equal(vehicleConnection(null, 'charger_free'), false);
  assert.equal(vehicleConnection(null, 'charger_fault'), null);
  assert.equal(vehicleConnection('controlpi_9v_pwm', 'charger_free'), true);
  assert.equal(vehicleConnection('controlpi_12v', 'charger_insert'), false);
});

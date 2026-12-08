require("dotenv").config();

const { randomUUID } = require("crypto");
const fs = require("fs");
const path = require("path");
const compression = require("compression");
const express = require("express");
const cookieParser = require("cookie-parser");
const helmet = require("helmet");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const rateLimit = require("express-rate-limit");
const pino = require("pino");
const pinoHttp = require("pino-http");
const config = require("./config");

const { getDeviceOnline, getDeviceShadow, getDeviceLogs, sendCommands } = require("./tuya_api");
const pgDb = require("./db/pg");
const usersRepo = require("./repositories/usersRepo");
const addressesRepo = require("./repositories/addressesRepo");
const stationsRepo = require("./repositories/stationsRepo");
const sessionsRepo = require("./repositories/sessionsRepo");
const energyReadingsRepo = require("./repositories/energyReadingsRepo");
const { reconcile, billingReady } = require("./services/energyValidation");
const { sessionPresentation } = require("./services/sessionPresentation");
const { sessionErrors } = require('./services/sessionErrors');
const { createExternalSessionHistory } = require('./services/externalSessionHistory');
const { vehicleConnection } = require('./services/pushTelemetry');
const authSessions = require('./services/authSessions');
const { createAdminPush } = require('./services/adminPush');
const chargingClientsRepo = require("./repositories/chargingClientsRepo");
const systemSettingsRepo = require("./repositories/systemSettingsRepo");

const app = express();
const appLogger = pino({
  level: config.isProd ? "info" : "debug",
});
const adminPush = createAdminPush({ db: pgDb, webpush: require('web-push'), config: config.push, logger: appLogger });
async function observePushSafely(stationId, status) {
  try { await adminPush.observe(stationId, status); }
  catch { appLogger.warn({ station_id: stationId }, 'Falha ao registrar evento Push; monitoramento preservado.'); }
}

if (config.isProd) {
  app.set("trust proxy", 1);
}
app.disable("x-powered-by");
const legacyPublicDir = path.join(__dirname, "public");
const frontendDistDir = path.join(__dirname, "web", "dist");
const frontendIndexPath = path.join(frontendDistDir, "index.html");
const hasFrontendDist = fs.existsSync(frontendIndexPath);

app.use(express.static(legacyPublicDir, { index: false }));

function extractStationId(req) {
  const candidates = [
    req.params?.station_id,
    req.query?.station_id,
    req.body?.station_id,
  ];

  for (const value of candidates) {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }

  return null;
}

function extractSessionId(req) {
  const candidates = [
    req.params?.session_id,
    req.query?.session_id,
    req.body?.session_id,
    req.body?.sessionId,
  ];

  for (const value of candidates) {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }

  return null;
}

function buildRequestLogContext(req) {
  return {
    method: req.method,
    route: req.originalUrl || req.url,
    user_id: req.user?.id ?? null,
    station_id: extractStationId(req),
    session_id: extractSessionId(req),
  };
}

function createRateLimiter({ windowMs, max, message, skip }) {
  return rateLimit({
    windowMs,
    max,
    skip,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      const resetTime = req.rateLimit?.resetTime instanceof Date
        ? req.rateLimit.resetTime.getTime()
        : Date.now() + windowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetTime - Date.now()) / 1000));

      return res.status(429).json({
        ok: false,
        success: false,
        error: message,
        retry_after_seconds: retryAfterSeconds,
      });
    },
  });
}

function buildErrorPayload(statusCode, publicMessage, error, extra = {}) {
  const fallbackMessage = statusCode >= 500
    ? "Erro interno do servidor."
    : "Requisicao invalida.";
  const errorMessage = publicMessage || fallbackMessage;
  const payload = {
    ok: false,
    success: false,
    error: errorMessage,
    ...extra,
  };

  if (publicMessage) {
    payload.message = publicMessage;
  }

  if (!config.isProd && error) {
    payload.details = String(error.message || error);
    if (error.stack) {
      payload.stack = error.stack;
    }
  }

  return payload;
}

function sendErrorResponse(res, statusCode, publicMessage, error, extra = {}) {
  if (error) {
    res.err = error;
  }

  return res.status(statusCode).json(buildErrorPayload(statusCode, publicMessage, error, extra));
}

const POLLING_API_PATHS = new Set([
  "/api/live",
  "/api/admin/live",
  "/api/session/current",
  "/api/admin/current-sessions",
]);

const apiRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: "Limite de requisicoes excedido. Tente novamente em alguns minutos.",
  skip: (req) => {
    if (req.method !== "GET") return false;
    const path = String(req.originalUrl || "").split("?", 1)[0];
    return POLLING_API_PATHS.has(path);
  },
});

const authRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: "Muitas tentativas neste endpoint sensivel. Aguarde antes de tentar novamente.",
});

app.use(pinoHttp({
  logger: appLogger,
  genReqId: (req, res) => {
    const headerId = String(req.headers["x-request-id"] || "").trim();
    const requestId = headerId || randomUUID();
    res.setHeader("x-request-id", requestId);
    return requestId;
  },
  customLogLevel: (_req, res, err) => {
    if (err || res.statusCode >= 500) return "error";
    if (res.statusCode >= 400) return "warn";
    return "info";
  },
  customSuccessMessage: (req, res) => `${req.method} ${req.originalUrl || req.url} ${res.statusCode}`,
  customErrorMessage: (req, res, err) => `${req.method} ${req.originalUrl || req.url} ${res.statusCode} - ${err.message}`,
  customProps: (req) => buildRequestLogContext(req),
  serializers: {
    req: (req) => ({
      id: req.id,
      method: req.method,
      url: req.originalUrl || req.url,
      remoteAddress: req.ip || req.socket?.remoteAddress || null,
      userAgent: req.headers["user-agent"] || null,
    }),
    res: (res) => ({
      statusCode: res.statusCode,
    }),
    err: (err) => ({
      type: err.name,
      message: err.message,
      stack: config.isProd ? undefined : err.stack,
    }),
  },
  customSuccessObject: (req, res, val) => ({
    ...val,
    ...buildRequestLogContext(req),
    status: res.statusCode,
  }),
  customErrorObject: (req, res, err, val) => ({
    ...val,
    ...buildRequestLogContext(req),
    status: res.statusCode,
    err: {
      type: err.name,
      message: err.message,
      stack: config.isProd ? undefined : err.stack,
    },
  }),
}));
app.use(helmet({
  contentSecurityPolicy: hasFrontendDist ? undefined : false,
}));
app.use(compression());
app.use(express.json());
app.use(cookieParser());
app.use("/api", apiRateLimiter);
app.use("/session", apiRateLimiter);
app.use(
  [
    "/auth/login",
    "/auth/register",
    "/api/login",
    "/api/register",
    "/admin/session/start",
    "/api/admin/start",
  ],
  authRateLimiter
);

const SESSION_WATCHDOG_INTERVAL_MS = 5000;
const AUTO_END_ZERO_POWER_THRESHOLD_KW = 0.1;
const AUTO_END_CONSECUTIVE_POLLS = 6;
const AUTO_END_EXPLICIT_CONSECUTIVE_POLLS = 3;
const AUTO_END_MIN_SESSION_AGE_SECONDS = 180;
const START_MIN_CURRENT_A = 2;
const START_MIN_POWER_KW = 0.5;
const ADMIN_SESSION_PAYMENT_STATUSES = new Set(["pendente", "pago", "cortesia", "n/a"]);
const USER_ROLES = new Set(["morador", "visitante"]);
const USER_APPROVAL_STATUSES = new Set(["pending", "approved", "rejected"]);
const USER_LIST_DEFAULT_LIMIT = 50;
const USER_LIST_MAX_LIMIT = 200;
const STATION_MIN_CURRENT_A = 6;
const STATION_MAX_CURRENT_A = 32;
const runningSessionMonitor = new Map();
const lastWatchdogReading = new Map();
const monitoredStations = new Map();
const monitoredSessions = new Map();
const startingSessions = new Set();
const failedStarts = new Map();
const pendingEnds = new Map();
const endedDuringStartup = new Set();
const reconciliationQueue = new Map();
let monitoringLoaded = false;
let loadMonitoringAfter = 0;

function cacheStation(station) {
  monitoredStations.set(String(station.id), station);
}

function cacheSession(session) {
  monitoredSessions.set(String(session.station_id), session);
}

function forgetSession(session) {
  if (!monitoringLoaded) endedDuringStartup.add(session.id);
  const key = String(session.station_id);
  if (monitoredSessions.get(key)?.id === session.id) monitoredSessions.delete(key);
  runningSessionMonitor.delete(session.id);
  lastWatchdogReading.delete(session.id);
  pendingEnds.delete(session.id);
}
const externalSessionBaselineCache = new Map();
const recordedExternalStarts = new WeakMap();
const totalPowerTrendCache = new Map();
let sessionWatchdogRunning = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parsePositiveInt(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

function parseNonNegativeInt(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

function parseIntegerInRange(value, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function normalizeUserRole(value) {
  const role = String(value || "").trim().toLowerCase();
  if (!role) return null;
  if (role === "resident") return "morador";
  if (role === "visitor") return "visitante";
  if (USER_ROLES.has(role)) return role;
  return null;
}

function normalizeApprovalStatus(value) {
  const status = String(value || "").trim().toLowerCase();
  if (!status) return null;
  if (USER_APPROVAL_STATUSES.has(status)) return status;
  return null;
}

function resolveRegistrationRole(value) {
  const rawRole = String(value || "").trim().toLowerCase();
  if (rawRole === "admin") {
    return { role: "morador", is_admin: true };
  }

  const role = normalizeUserRole(rawRole);
  if (!role) return null;
  return { role, is_admin: false };
}

function normalizeRegisterAddresses(rawAddresses, fallbackTower, fallbackApartment) {
  const source = Array.isArray(rawAddresses) ? rawAddresses : [];
  const normalized = source
    .map((address, index) => {
      const tower = String(address?.tower || "").trim().toLowerCase();
      const apartment = String(address?.apartment || "").trim();
      const label = String(address?.label || "").trim();
      return {
        tower,
        apartment,
        label: label || (index === 0 ? "Principal" : `Endereco ${index + 1}`),
      };
    })
    .filter((address) => address.tower && address.apartment);

  if (normalized.length > 0) return normalized;

  const tower = String(fallbackTower || "").trim().toLowerCase();
  const apartment = String(fallbackApartment || "").trim();
  if (!tower || !apartment) return [];

  return [{ tower, apartment, label: "Principal" }];
}

function mapRegistrationAddressToAddressPayload(address, index) {
  return {
    label: String(address.label || (index === 0 ? "Principal" : `Endereco ${index + 1}`)).trim(),
    street: `Torre ${String(address.tower || "").trim()}`,
    number: String(address.apartment || "").trim(),
    complement: null,
    neighborhood: null,
    city: null,
    state: null,
    zip: null,
    is_default: index === 0,
  };
}

function parseAddressPayload(body, { requireLabel = false } = {}) {
  const payload = {};

  for (const field of ["label", "street", "number", "complement", "neighborhood", "city", "state", "zip"]) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      payload[field] = body[field] == null ? null : String(body[field]).trim();
    }
  }

  if (requireLabel) {
    payload.label = String(body.label || "").trim();
  }

  if (Object.prototype.hasOwnProperty.call(payload, "label") && !payload.label) {
    return { error: "label e obrigatorio." };
  }

  if (Object.prototype.hasOwnProperty.call(body, "is_default")) {
    if (typeof body.is_default !== "boolean") {
      return { error: "is_default deve ser boolean." };
    }
    payload.is_default = body.is_default;
  }

  return { payload };
}

async function ensureUserHasAddresses(user) {
  if (!user?.id) return [];

  const existingAddresses = await addressesRepo.listByUser(user.id);
  if (existingAddresses.length > 0) return existingAddresses;
  if (!user.tower || !user.apartment) return existingAddresses;

  await addressesRepo.createForUser(
    user.id,
    mapRegistrationAddressToAddressPayload(
      {
        label: "Principal",
        tower: user.tower,
        apartment: user.apartment,
      },
      0
    )
  );

  return addressesRepo.listByUser(user.id);
}

function toFiniteNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const n = Number(value.replace(",", "."));
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function round2(value) {
  const n = toFiniteNumber(value);
  if (n == null) return null;
  return Number(n.toFixed(2));
}

function findDp(statusData, code) {
  const result = statusData?.result;
  const arr = Array.isArray(result)
    ? result
    : (Array.isArray(result?.properties) ? result.properties : []);
  return arr.find((item) => item.code === code);
}

function readDpNumber(statusData, code) {
  return toFiniteNumber(findDp(statusData, code)?.value);
}

function readDpString(statusData, code) {
  const value = findDp(statusData, code)?.value;
  if (value == null) return null;
  return String(value);
}

function scale2ToKwh(raw) {
  const n = toFiniteNumber(raw);
  if (n == null) return null;
  return n / 100;
}

function extractDeviceLogs(response) {
  return Array.isArray(response?.result?.logs) ? response.result.logs : [];
}

async function resolveExternalSessionEnergy(deviceId, totalKwh, charging) {
  if (!charging || totalKwh == null) {
    externalSessionBaselineCache.delete(deviceId);
    return { energyKwh: null, startedAt: null, source: null };
  }

  const cached = externalSessionBaselineCache.get(deviceId);
  if (cached && totalKwh >= cached.startTotalKwh) {
    return {
      energyKwh: Math.max(0, totalKwh - cached.startTotalKwh),
      startedAt: cached.startedAt,
      source: "tuya_total_delta",
    };
  }

  const endTime = Date.now();
  const startTime = endTime - (48 * 60 * 60 * 1000);
  const stateResponse = await getDeviceLogs(deviceId, {
    code: "work_state",
    startTime,
    endTime,
  });
  const stateLogs = extractDeviceLogs(stateResponse)
    .filter((item) => Number.isFinite(Number(item.event_time)))
    .sort((a, b) => Number(b.event_time) - Number(a.event_time));

  const currentChargingEvents = [];
  for (const item of stateLogs) {
    if (item.value === "charger_charging") {
      currentChargingEvents.push(item);
      continue;
    }
    if (currentChargingEvents.length > 0) break;
  }

  if (currentChargingEvents.length === 0) {
    return { energyKwh: null, startedAt: null, source: null };
  }

  const chargingStartedAtMs = Math.min(
    ...currentChargingEvents.map((item) => Number(item.event_time))
  );
  const energyResponse = await getDeviceLogs(deviceId, {
    code: "forward_energy_total",
    startTime: chargingStartedAtMs - (15 * 60 * 1000),
    endTime: chargingStartedAtMs + (15 * 60 * 1000),
  });
  const energyLogs = extractDeviceLogs(energyResponse)
    .map((item) => ({
      time: Number(item.event_time),
      totalKwh: scale2ToKwh(item.value),
    }))
    .filter((item) => Number.isFinite(item.time) && item.totalKwh != null)
    .sort((a, b) => a.time - b.time);

  const beforeStart = energyLogs.filter((item) => item.time <= chargingStartedAtMs);
  const baseline = beforeStart[beforeStart.length - 1] || energyLogs[0] || null;
  if (!baseline || totalKwh < baseline.totalKwh) {
    return { energyKwh: null, startedAt: new Date(chargingStartedAtMs).toISOString(), source: null };
  }

  const sessionBaseline = {
    startTotalKwh: baseline.totalKwh,
    startedAt: new Date(chargingStartedAtMs).toISOString(),
  };
  externalSessionBaselineCache.set(deviceId, sessionBaseline);

  return {
    energyKwh: Math.max(0, totalKwh - baseline.totalKwh),
    startedAt: sessionBaseline.startedAt,
    source: "tuya_total_delta",
  };
}

function median(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

async function resolveTotalPowerTrend(deviceId, charging) {
  if (!charging) {
    totalPowerTrendCache.delete(deviceId);
    return null;
  }

  const cached = totalPowerTrendCache.get(deviceId);
  if (cached && Date.now() - cached.cachedAt < 60_000) return cached.powerKw;

  const endTime = Date.now();
  const response = await getDeviceLogs(deviceId, {
    code: "forward_energy_total",
    startTime: endTime - (20 * 60 * 1000),
    endTime,
  });
  const samples = extractDeviceLogs(response)
    .map((item) => ({
      time: Number(item.event_time),
      totalKwh: scale2ToKwh(item.value),
    }))
    .filter((item) => Number.isFinite(item.time) && item.totalKwh != null)
    .sort((a, b) => a.time - b.time);

  const rates = [];
  for (let index = 1; index < samples.length; index += 1) {
    const elapsedHours = (samples[index].time - samples[index - 1].time) / 3_600_000;
    const energyKwh = samples[index].totalKwh - samples[index - 1].totalKwh;
    const powerKw = elapsedHours > 0 ? energyKwh / elapsedHours : null;
    if (powerKw != null && Number.isFinite(powerKw) && powerKw > 0 && powerKw <= 100) {
      rates.push(powerKw);
    }
  }

  const powerKw = median(rates.slice(-8));
  if (powerKw != null) {
    totalPowerTrendCache.set(deviceId, { powerKw, cachedAt: Date.now() });
  }
  return powerKw;
}

function decodePhase(statusData, code = "phase_a") {
  const dp = findDp(statusData, code);
  if (typeof dp?.value !== "string" || !dp.value) return null;

  try {
    const raw = Buffer.from(dp.value, "base64");
    if (raw.length < 8) return null;

    return {
      voltageV: raw.readUInt16BE(0) / 10,
      currentA: raw.readUIntBE(2, 3) / 1000,
      powerKw: raw.readUIntBE(5, 3) / 1000,
      observedAt: Number.isFinite(Number(dp.time))
        ? new Date(Number(dp.time)).toISOString()
        : null,
    };
  } catch (_error) {
    return null;
  }
}

function pickPowerKwFromStatus(statusData) {
  const totalKw = measuredTotalPowerKw(statusData);
  if (totalKw != null) return totalKw;
  const phaseA = decodePhase(statusData);
  if (phaseA?.powerKw != null) return phaseA.powerKw;

  const raw =
    readDpNumber(statusData, "power_total") ??
    readDpNumber(statusData, "cur_power") ??
    readDpNumber(statusData, "charge_power") ??
    readDpNumber(statusData, "power");

  if (raw == null) return null;
  if (raw <= 0) return 0;
  return raw / 1000;
}

function measuredTotalPowerKw(statusData) {
  if (!findDp(statusData, "phase_b") && !findDp(statusData, "phase_c")) return null;
  const total = readDpNumber(statusData, "power_total");
  if (total != null && total >= 0) return total / 1000;
  const phases = ["phase_a", "phase_b", "phase_c"].map(code => decodePhase(statusData, code));
  return phases.every(Boolean) ? phases.reduce((sum, phase) => sum + phase.powerKw, 0) : null;
}

function pickCurrentAFromStatus(statusData) {
  const phaseA = decodePhase(statusData);
  if (phaseA?.currentA != null) return phaseA.currentA;

  return (
    readDpNumber(statusData, "current") ??
    readDpNumber(statusData, "cur_current") ??
    readDpNumber(statusData, "charge_current") ??
    readDpNumber(statusData, "current_a")
  );
}

function hasEffectiveChargingFlow(statusData) {
  const currentA = pickCurrentAFromStatus(statusData);
  const powerKw = pickPowerKwFromStatus(statusData);

  return {
    ok: (currentA != null && currentA >= START_MIN_CURRENT_A)
      || (powerKw != null && powerKw >= START_MIN_POWER_KW),
    currentA,
    powerKw,
  };
}

function normalizeStatusToken(value) {
  if (value == null) return null;
  return String(value).trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function appendSessionNote(existingNotes, extraNote) {
  const current = String(existingNotes || "").trim();
  const extra = String(extraNote || "").trim();
  if (!extra) return current || null;
  if (!current) return extra;
  return `${current}\n${extra}`;
}

function detectExplicitChargingEnd(statusData) {
  const terminalByCode = {
    work_state: new Set(["charger_end", "charger_finish", "charger_finished"]),
    charge_status: new Set(["charge_completed", "charge_complete", "completed", "complete", "finished", "finish", "end"]),
    charging_state: new Set(["charge_completed", "charge_complete", "completed", "complete", "finished", "finish", "end"]),
  };

  for (const [code, expectedValues] of Object.entries(terminalByCode)) {
    const rawValue = readDpString(statusData, code);
    const token = normalizeStatusToken(rawValue);
    if (!token || !expectedValues.has(token)) continue;
    return { code, value: rawValue };
  }

  return null;
}

function didChargingEnd(statusData, monitorState = {}, runningSession = null) {
  const powerKw = pickPowerKwFromStatus(statusData);
  const elapsedSeconds = runningSession ? calcElapsedSeconds(runningSession.start_time) : null;
  const eligibleByAge = elapsedSeconds == null || elapsedSeconds >= AUTO_END_MIN_SESSION_AGE_SECONDS;
  const oldExplicitCount = Number.isInteger(monitorState.explicitEndCount) ? monitorState.explicitEndCount : 0;
  const oldZeroCount = Number.isInteger(monitorState.zeroPowerCount) ? monitorState.zeroPowerCount : 0;
  const telemetryTime = Number(findDp(statusData, 'phase_a')?.time);
  const freshPower = !Number.isFinite(telemetryTime) || Date.now() - telemetryTime <= config.energyValidation.maxGapSeconds * 1000;
  const effectiveFlow = freshPower && hasEffectiveChargingFlow(statusData).ok;
  let explicitEnd = effectiveFlow ? null : detectExplicitChargingEnd(statusData);
  if (explicitEnd && runningSession) {
    const endSignalTime = Number(findDp(statusData, explicitEnd.code)?.time);
    if (Number.isFinite(endSignalTime) && endSignalTime < new Date(runningSession.start_time).getTime()) explicitEnd = null;
  }

  if (explicitEnd) {
    const explicitEndCount = eligibleByAge ? oldExplicitCount + 1 : oldExplicitCount;
    if (explicitEndCount >= AUTO_END_EXPLICIT_CONSECUTIVE_POLLS) {
      return {
        ended: true,
        reason: `charger reported finished (${explicitEnd.code}=${explicitEnd.value}) for ${explicitEndCount} polls`,
        source: "explicit_status",
        explicitEndCount,
        zeroPowerCount: 0,
        powerKw,
      };
    }

    return {
      ended: false,
      reason: null,
      source: null,
      explicitEndCount,
      zeroPowerCount: 0,
      powerKw,
    };
  }

  const zeroPower = !effectiveFlow && findDp(statusData, 'work_state')?.value !== 'charger_charging'
    && powerKw != null && powerKw <= AUTO_END_ZERO_POWER_THRESHOLD_KW && eligibleByAge;
  const zeroPowerCount = zeroPower ? oldZeroCount + 1 : 0;

  if (zeroPowerCount >= AUTO_END_CONSECUTIVE_POLLS) {
    return {
      ended: true,
      reason: `power stayed at ${AUTO_END_ZERO_POWER_THRESHOLD_KW.toFixed(1)} kW or below for ${zeroPowerCount} polls`,
      source: "power_zero",
      explicitEndCount: 0,
      zeroPowerCount,
      powerKw,
    };
  }

  return {
    ended: false,
    reason: null,
    source: null,
    explicitEndCount: 0,
    zeroPowerCount,
    powerKw,
  };
}

function calcElapsedSeconds(startTimeValue) {
  if (!startTimeValue) return 0;
  const start = startTimeValue instanceof Date ? startTimeValue : new Date(startTimeValue);
  if (Number.isNaN(start.getTime())) return 0;
  return Math.max(0, Math.floor((Date.now() - start.getTime()) / 1000));
}

function estimatePowerKwFromSession(kwhEstimated, elapsedSeconds) {
  const kwh = toFiniteNumber(kwhEstimated);
  const sec = toFiniteNumber(elapsedSeconds);
  if (kwh == null || sec == null || sec <= 0) return null;
  const kw = kwh / (sec / 3600);
  if (!Number.isFinite(kw) || kw < 0) return null;
  return kw;
}

function isActivelyCharging(workState, sw) {
  if (workState === "charger_end" || workState === "charger_free") return false;
  if (workState === "charger_charging") return true;
  return sw === true && !workState;
}

function pickChargerStateLabel(workState, sw) {
  if (workState === "charger_end") return "Finalizado (carro ainda conectado)";
  if (workState === "charger_free") return "Livre";
  if (workState === "charger_charging" || (sw === true && !workState)) return "Carregando";
  return `Estado: ${workState || "desconhecido"}`;
}

function getEnvTariffPerKwh() {
  const n = Number(config.priceFallback);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

function getEnvDefaultChargeCurrentA() {
  const n = parseIntegerInRange(config.defaultChargeCurrentA, STATION_MIN_CURRENT_A, STATION_MAX_CURRENT_A);
  return n ?? 32;
}

async function getSystemSettings() {
  const rows = await systemSettingsRepo.getAll();
  const valuesByKey = Object.fromEntries(rows.map((row) => [row.key, row.value]));

  const pricePerKwh = toFiniteNumber(valuesByKey.price_per_kwh);
  const defaultChargeCurrentA = parseIntegerInRange(
    valuesByKey.default_charge_current_a,
    STATION_MIN_CURRENT_A,
    STATION_MAX_CURRENT_A
  );

  return {
    price_per_kwh: pricePerKwh != null && pricePerKwh > 0 ? pricePerKwh : getEnvTariffPerKwh(),
    default_charge_current_a: defaultChargeCurrentA ?? getEnvDefaultChargeCurrentA(),
  };
}

async function getTariffPerKwh() {
  return (await getSystemSettings()).price_per_kwh;
}

async function getDefaultChargeCurrentA() {
  return (await getSystemSettings()).default_charge_current_a;
}

function isDatabaseUnavailableError(error) {
  const message = String(error?.message || error || "");
  const code = String(error?.code || "");

  if (message.includes("AggregateError")) return true;
  if (message.includes("ECONNREFUSED")) return true;
  if (message.includes("ENOTFOUND")) return true;
  if (message.includes("ETIMEDOUT")) return true;
  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "ETIMEDOUT") return true;

  return false;
}

function getAuthCookieOptions() {
  const options = {
    httpOnly: true,
    secure: config.isProd || config.cookie.secure,
    sameSite: config.cookie.sameSite,
    path: config.cookie.path,
  };

  if (config.cookie.domain) {
    options.domain = config.cookie.domain;
  }

  return options;
}

function setAuthCookie(res, token, maxAge) {
  res.cookie(config.cookie.name, token, { ...getAuthCookieOptions(), ...(maxAge == null ? {} : { maxAge }) });
}

function clearAuthCookie(res) {
  res.clearCookie(config.cookie.name, getAuthCookieOptions());
}

function hasTuyaCredentials() {
  return Boolean(config.tuya.clientId && config.tuya.clientSecret && config.tuya.endpoint);
}

function toAuthUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    cpf: user.cpf ?? null,
    is_admin: user.is_admin === true,
    role: user.role ?? null,
    approval_status: user.approval_status ?? "approved",
    tower: user.tower ?? null,
    apartment: user.apartment ?? null,
  };
}

async function requireAuth(req, res, next) {
  try {
    const token = req.cookies?.[config.cookie.name];
    if (!token) return res.status(401).json({ success: false, message: "Nao autenticado." });

    const decoded = jwt.verify(token, config.jwtSecret);
    const userId = Number(decoded?.id);
    if (!Number.isFinite(userId) || userId <= 0) {
      return res.status(401).json({ success: false, message: "Token invalido." });
    }

    const user = await usersRepo.findById(userId);
    if (!user) return res.status(401).json({ success: false, message: "Usuario nao encontrado." });
    if (user.approval_status === 'rejected') return res.status(401).json({ success: false, message: 'Acesso revogado.' });
    const authSessionId = await authSessions.validate(token, decoded);
    if (!authSessionId) return res.status(401).json({ success: false, message: 'Sessão expirada ou revogada.' });

    req.user = user;
    req.authSessionId = authSessionId;
    res.locals.userId = user.id;
    return next();
  } catch (_error) {
    return res.status(401).json({ success: false, message: "Token invalido ou expirado." });
  }
}

function requireAdmin(req, res, next) {
  if (req.user?.is_admin !== true) {
    return res.status(403).json({ success: false, message: "Acesso restrito a administradores." });
  }
  return next();
}

function diagnoseStartFailure(statusData) {
  if (!statusData) {
    return {
      reasonCode: "no_status_after_start",
      reasonMessage: "Nao foi possivel confirmar status do carregador apos iniciar.",
    };
  }

  const workState = findDp(statusData, "work_state")?.value || null;
  const connectionState = findDp(statusData, "connection_state")?.value || null;
  const sw = findDp(statusData, "switch")?.value ?? null;
  const currentSet = readDpNumber(statusData, "charge_cur_set");
  const flow = hasEffectiveChargingFlow(statusData);
  const connected = vehicleConnection(connectionState, workState);

  if (connected === false) {
    return {
      reasonCode: "vehicle_not_connected",
      reasonMessage: "Carro nao detectado pelo carregador (cabo/plug/estado do veiculo).",
    };
  }

  if (sw !== true) {
    return {
      reasonCode: "switch_not_on",
      reasonMessage: "Comando de ligar nao foi mantido pelo carregador.",
    };
  }

  if (workState && workState !== "charger_charging") {
    return {
      reasonCode: "not_in_charging_state",
      reasonMessage: `Carregador ligado, mas fora de charging (work_state=${workState}).`,
    };
  }

  if (workState === "charger_charging" || sw === true) {
    const currentText = flow.currentA == null ? "indisponível" : `${round2(flow.currentA)} A`;
    const powerText = flow.powerKw == null ? "indisponível" : `${round2(flow.powerKw)} kW`;
    const targetText = currentSet == null ? "" : ` Corrente configurada: ${currentSet} A.`;
    return {
      reasonCode: "charging_current_too_low",
      reasonMessage: `O carregador ligou, mas não iniciou carga efetiva. Corrente medida: ${currentText}; potência: ${powerText}.${targetText} Verifique se o carro aceitou a carga, se há limite no veículo ou se o cabo/conector está corretamente encaixado.`,
    };
  }

  return {
    reasonCode: "start_not_confirmed",
    reasonMessage: "Nao foi possivel confirmar o inicio da carga no tempo esperado.",
  };
}

function isUniqueRunningByStation(error) {
  return error?.code === "23505" && error?.constraint === "ux_sessions_one_running_per_station";
}

function isUniqueRunningByUser(error) {
  return error?.code === "23505" && error?.constraint === "ux_sessions_one_running_per_user";
}

async function getStationForOperation(stationId, requireActive = true) {
  const station = await stationsRepo.getById(stationId);
  if (!station) return null;
  if (requireActive && station.is_active !== true) return null;
  return station;
}

app.get("/health", (_req, res) => res.json({ ok: true }));

app.get("/health/db", async (req, res) => {
  try {
    await pgDb.healthcheck();
    return res.status(200).json({ ok: true, db: "postgres" });
  } catch (error) {
    if (isDatabaseUnavailableError(error)) {
      return sendErrorResponse(
        res,
        503,
        "Postgres indisponivel",
        error,
        { db: "postgres" }
      );
    }
    return sendErrorResponse(res, 500, "Falha no health check do banco", error, { db: "postgres" });
  }
});

app.get("/health/tuya", (_req, res) => {
  if (!hasTuyaCredentials()) {
    return sendErrorResponse(res, 503, "Tuya nao configurado");
  }

  return res.status(200).json({
    ok: true,
    tuya: "configured",
    device_id_configured: Boolean(config.tuya.deviceId),
  });
});

if (!config.isProd) {
  app.get("/api/debug/cookie-config", (_req, res) => {
    return res.json({
      cookieName: config.cookie.name,
      secure: config.cookie.secure,
      sameSite: config.cookie.sameSite,
      domain: config.cookie.domain ?? null,
      path: config.cookie.path,
      nodeEnv: config.nodeEnv,
    });
  });
}

if (!hasFrontendDist) {
  app.use(express.static(legacyPublicDir));

  app.get("/", (req, res) => {
    res.send("Servidor do Carregador rodando. Use /health para testar.");
  });
}

app.post("/auth/register", async (req, res) => {
  try {
    let { name, email, cpf, password, role, tower, apartment, addresses } = req.body || {};

    name = (name || "").trim();
    email = (email || "").trim().toLowerCase();
    cpf = (cpf || "").replace(/\D/g, "");
    role = (role || "").trim().toLowerCase();
    password = String(password || "");

    const normalizedAddresses = normalizeRegisterAddresses(addresses, tower, apartment);
    const primaryAddress = normalizedAddresses[0] || null;
    tower = primaryAddress?.tower || String(tower || "").trim().toLowerCase();
    apartment = primaryAddress?.apartment || String(apartment || "").trim();

    if (!name) return res.status(400).json({ success: false, message: "Nome e obrigatorio." });
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: "Email invalido." });
    }
    if (!cpf || cpf.length !== 11) {
      return res.status(400).json({ success: false, message: "CPF invalido (11 numeros)." });
    }
    if (normalizedAddresses.length === 0) {
      return res.status(400).json({ success: false, message: "Informe ao menos uma unidade valida." });
    }
    if (!password || password.length < 8) {
      return res.status(400).json({ success: false, message: "Senha deve ter no minimo 8 caracteres." });
    }

    const allowedTowers = ["mississipi", "missouri"];
    const registrationRole = resolveRegistrationRole(role);

    if (!registrationRole) {
      return res.status(400).json({ success: false, message: "role invalido. Use morador|visitante." });
    }
    if (!allowedTowers.includes(tower)) {
      return res.status(400).json({ success: false, message: "tower invalida. Use mississipi|missouri." });
    }
    if (normalizedAddresses.some((address) => !allowedTowers.includes(address.tower))) {
      return res.status(400).json({ success: false, message: "Cada endereco deve usar mississipi ou missouri como torre." });
    }

    const approvalStatus = registrationRole.is_admin ? "approved" : "pending";
    const approvedAt = approvalStatus === "approved" ? new Date() : null;

    const user = await usersRepo.create({
      name,
      email,
      password_hash: bcrypt.hashSync(password, 10),
      is_admin: registrationRole.is_admin,
      cpf,
      role: registrationRole.role,
      tower,
      apartment,
      approval_status: approvalStatus,
      approved_at: approvedAt,
    });

    for (const [index, address] of normalizedAddresses.entries()) {
      await addressesRepo.createForUser(
        user.id,
        mapRegistrationAddressToAddressPayload(address, index)
      );
    }

    return res.json({
      success: true,
      message: "Usuario cadastrado.",
      user: toAuthUser(user),
    });
  } catch (error) {
    if (error?.code === "DUPLICATE_EMAIL") {
      return res.status(409).json({ success: false, message: "Email ja cadastrado" });
    }
    return sendErrorResponse(res, 500, "Erro ao cadastrar usuario.", error);
  }
});

app.post("/auth/login", async (req, res) => {
  try {
    let { email, emailOrCpf, password } = req.body || {};
    email = String(email || emailOrCpf || "").trim().toLowerCase();
    password = String(password || "");

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, message: "Email invalido." });
    }
    if (!password) return res.status(400).json({ success: false, message: "Informe a senha." });

    const user = await usersRepo.findByEmail(email);
    if (!user) return res.status(401).json({ success: false, message: "Credenciais invalidas." });

    const ok = bcrypt.compareSync(password, user.password_hash);
    if (!ok) return res.status(401).json({ success: false, message: "Credenciais invalidas." });

    if (user.approval_status === "rejected") {
      return res.status(403).json({ success: false, message: "Seu cadastro foi reprovado. Fale com a administracao." });
    }

    const loggedUser = await usersRepo.setLastLoginAt(user.id);

    await authSessions.revokeToken(req.cookies?.[config.cookie.name]);
    const issued = authSessions.issueToken(user, req.body?.remember_me === true);
    await authSessions.create(issued, user.id);
    setAuthCookie(res, issued.token, issued.maxAge);
    return res.json({
      success: true,
      message: "Login ok",
      user: toAuthUser(loggedUser || user),
    });
  } catch (error) {
    if (isDatabaseUnavailableError(error)) {
      return sendErrorResponse(
        res,
        503,
        "Banco de dados indisponivel. Verifique o Postgres e a DATABASE_URL.",
        error
      );
    }
    return sendErrorResponse(res, 500, "Erro no login", error);
  }
});

app.get("/auth/me", requireAuth, (req, res) => res.json({ success: true, user: toAuthUser(req.user) }));
app.get("/api/me", requireAuth, (req, res) => res.json({ success: true, user: toAuthUser(req.user) }));
app.patch("/api/me", requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const payload = {};

    if (Object.prototype.hasOwnProperty.call(body, "name")) {
      const name = String(body.name || "").trim();
      if (!name) return res.status(400).json({ success: false, message: "Nome e obrigatorio." });
      payload.name = name;
    }

    if (Object.prototype.hasOwnProperty.call(body, "email")) {
      const email = String(body.email || "").trim().toLowerCase();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ success: false, message: "Email invalido." });
      }
      payload.email = email;
    }

    if (Object.prototype.hasOwnProperty.call(body, "cpf")) {
      const cpf = String(body.cpf || "").replace(/\D/g, "");
      if (cpf && cpf.length !== 11) {
        return res.status(400).json({ success: false, message: "CPF invalido (11 numeros)." });
      }
      payload.cpf = cpf || null;
    }

    if (Object.prototype.hasOwnProperty.call(body, "tower")) {
      payload.tower = String(body.tower || "").trim().toLowerCase() || null;
    }

    if (Object.prototype.hasOwnProperty.call(body, "apartment")) {
      payload.apartment = String(body.apartment || "").trim() || null;
    }

    if (Object.keys(payload).length === 0) {
      return res.status(400).json({ success: false, message: "Nenhum campo valido para atualizar." });
    }

    const user = await usersRepo.updateProfile(req.user.id, payload);
    if (!user) return res.status(404).json({ success: false, message: "Usuario nao encontrado." });

    return res.json({ success: true, user: toAuthUser(user) });
  } catch (error) {
    if (error?.code === "DUPLICATE_EMAIL") {
      return res.status(409).json({ success: false, message: "Email ja cadastrado." });
    }
    if (error?.code === "DUPLICATE_CPF") {
      return res.status(409).json({ success: false, message: "CPF ja cadastrado." });
    }
    return sendErrorResponse(res, 500, "Erro ao atualizar perfil.", error);
  }
});
app.patch("/api/me/password", requireAuth, async (req, res) => {
  try {
    const currentPassword = String(req.body?.current_password || "");
    const newPassword = String(req.body?.new_password || "");

    if (!currentPassword) {
      return res.status(400).json({ success: false, message: "Informe a senha atual." });
    }
    if (!newPassword || newPassword.length < 8) {
      return res.status(400).json({ success: false, message: "Nova senha deve ter no minimo 8 caracteres." });
    }

    const user = await usersRepo.findByIdWithPassword(req.user.id);
    if (!user) return res.status(404).json({ success: false, message: "Usuario nao encontrado." });

    const ok = bcrypt.compareSync(currentPassword, user.password_hash);
    if (!ok) return res.status(401).json({ success: false, message: "Senha atual incorreta." });

    await usersRepo.updateProfile(req.user.id, {
      password_hash: bcrypt.hashSync(newPassword, 10),
    });

    return res.json({ success: true, message: "Senha atualizada." });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao alterar senha.", error);
  }
});
async function logoutSession(req, res) {
  try {
    await authSessions.revokeToken(req.cookies?.[config.cookie.name]);
    clearAuthCookie(res);
    return res.json({ ok: true });
  } catch (error) { return sendErrorResponse(res, 503, 'Não foi possível revogar a sessão. Tente sair novamente.', error); }
}
app.post('/auth/logout', logoutSession);
app.post('/api/logout', logoutSession);

app.delete('/api/auth/sessions/:id', requireAuth, async (req, res) => {
  await pgDb.query('UPDATE auth_sessions SET revoked_at=NOW() WHERE id=$1 AND user_id=$2', [req.params.id, req.user.id]);
  return res.json({ success: true });
});
app.get('/api/auth/sessions', requireAuth, async (req, res) => {
  const sessions = await pgDb.query('SELECT id,created_at,expires_at,revoked_at FROM auth_sessions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 30', [req.user.id]);
  return res.json({ success: true, current: req.authSessionId, sessions });
});

app.get('/api/admin/push', requireAuth, requireAdmin, async (req, res) => {
  const [subscription] = await pgDb.query('SELECT id FROM push_subscriptions WHERE auth_session_id=$1 AND enabled=TRUE LIMIT 1', [req.authSessionId]);
  return res.json({ success: true, configured: adminPush.configured(), publicKey: config.push.publicKey, enabled: Boolean(subscription) });
});
app.post('/api/admin/push', requireAuth, requireAdmin, async (req, res) => {
  try {
    await adminPush.subscribe(req.authSessionId, req.body?.subscription);
    return res.json({ success: true });
  } catch (error) { return sendErrorResponse(res, error.statusCode || 500, error.statusCode ? error.message : 'Falha ao ativar notificações.', error); }
});
app.delete('/api/admin/push', requireAuth, requireAdmin, async (req, res) => {
  await pgDb.query('UPDATE push_subscriptions SET enabled=FALSE WHERE auth_session_id=$1', [req.authSessionId]);
  return res.json({ success: true });
});

app.get("/api/my/addresses", requireAuth, async (req, res) => {
  try {
    const addresses = await ensureUserHasAddresses(req.user);
    return res.json({ success: true, addresses });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao listar enderecos", error);
  }
});

app.post("/api/my/addresses", requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const label = String(body.label || "").trim();
    if (!label) return res.status(400).json({ success: false, message: "label e obrigatorio." });

    const address = await addressesRepo.createForUser(req.user.id, {
      label,
      street: body.street == null ? null : String(body.street).trim(),
      number: body.number == null ? null : String(body.number).trim(),
      complement: body.complement == null ? null : String(body.complement).trim(),
      neighborhood: body.neighborhood == null ? null : String(body.neighborhood).trim(),
      city: body.city == null ? null : String(body.city).trim(),
      state: body.state == null ? null : String(body.state).trim(),
      zip: body.zip == null ? null : String(body.zip).trim(),
      is_default: body.is_default === true,
    });

    return res.status(201).json({ success: true, address });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao criar endereco", error);
  }
});

app.patch("/api/my/addresses/:id", requireAuth, async (req, res) => {
  try {
    const addressId = parsePositiveInt(req.params.id);
    if (!addressId) return res.status(400).json({ success: false, message: "id invalido." });

    const body = req.body || {};
    const payload = {};
    for (const field of ["label", "street", "number", "complement", "neighborhood", "city", "state", "zip"]) {
      if (Object.prototype.hasOwnProperty.call(body, field)) {
        payload[field] = body[field] == null ? null : String(body[field]).trim();
      }
    }
    if (Object.prototype.hasOwnProperty.call(payload, "label") && !payload.label) {
      return res.status(400).json({ success: false, message: "label e obrigatorio." });
    }
    if (Object.prototype.hasOwnProperty.call(body, "is_default")) {
      if (typeof body.is_default !== "boolean") {
        return res.status(400).json({ success: false, message: "is_default deve ser boolean." });
      }
      payload.is_default = body.is_default;
    }

    const updated = await addressesRepo.updateForUser(addressId, req.user.id, payload);
    if (!updated) return res.status(404).json({ success: false, message: "Endereco nao encontrado." });
    return res.json({ success: true, address: updated });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao atualizar endereco", error);
  }
});

app.delete("/api/my/addresses/:id", requireAuth, async (req, res) => {
  try {
    const addressId = parsePositiveInt(req.params.id);
    if (!addressId) return res.status(400).json({ success: false, message: "id invalido." });

    const deleted = await addressesRepo.deleteForUser(addressId, req.user.id);
    if (!deleted) return res.status(404).json({ success: false, message: "Endereco nao encontrado." });
    return res.json({ success: true });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao remover endereco", error);
  }
});

app.get("/api/stations", requireAuth, async (req, res) => {
  try {
    const stations = await stationsRepo.listActive();
    return res.json({
      success: true,
      stations: stations.map((station) => ({
        id: station.id,
        name: station.name,
        location_label: station.location_label,
        max_current_a: station.max_current_a,
      })),
    });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao listar estacoes", error);
  }
});

app.get("/api/admin/stations", requireAuth, requireAdmin, async (req, res) => {
  try {
    const stations = await stationsRepo.listAll();
    return res.json({
      success: true,
      stations: stations.map((station) => ({
        id: station.id,
        name: station.name,
        location_label: station.location_label,
        is_active: station.is_active === true,
        max_current_a: station.max_current_a,
        tuya_device_id: station.tuya_device_id,
      })),
    });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao listar estacoes", error);
  }
});

app.get("/api/admin/charging-clients", requireAuth, requireAdmin, async (_req, res) => {
  try {
    const clients = await chargingClientsRepo.listAll();
    return res.json({
      success: true,
      clients: clients.map(mapChargingClientForUi),
    });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao listar clientes", error);
  }
});

app.post("/api/admin/charging-clients", requireAuth, requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const name = String(body.name || "").trim();
    const tower = normalizeNullableText(body.tower);
    const apartment = normalizeNullableText(body.apartment);
    const tariffPerKwh = body.tariff_per_kwh == null || String(body.tariff_per_kwh).trim() === '' ? null : toFiniteNumber(body.tariff_per_kwh);
    if (body.tariff_per_kwh != null && String(body.tariff_per_kwh).trim() !== '' && (tariffPerKwh == null || tariffPerKwh < 0)) {
      return res.status(400).json({ success: false, message: 'Valor do kWh deve ser um número não negativo.' });
    }

    if (!name) {
      return res.status(400).json({ success: false, message: "Nome do cliente e obrigatorio." });
    }

    const client = await chargingClientsRepo.create({ name, tower, apartment, tariff_per_kwh: tariffPerKwh });
    return res.status(201).json({
      success: true,
      client: mapChargingClientForUi(client),
    });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao cadastrar cliente", error);
  }
});

app.get("/api/admin/settings", requireAuth, requireAdmin, async (req, res) => {
  try {
    const settings = await getSystemSettings();
    return res.json({ success: true, settings });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao carregar configuracoes", error);
  }
});

app.patch("/api/admin/settings", requireAuth, requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const updates = {};

    if (Object.prototype.hasOwnProperty.call(body, "price_per_kwh")) {
      const pricePerKwh = toFiniteNumber(body.price_per_kwh);
      if (pricePerKwh == null || pricePerKwh <= 0) {
        return res.status(400).json({ success: false, message: "price_per_kwh deve ser numero maior que zero." });
      }
      updates.price_per_kwh = String(pricePerKwh);
    }

    if (Object.prototype.hasOwnProperty.call(body, "default_charge_current_a")) {
      const current = parseIntegerInRange(body.default_charge_current_a, STATION_MIN_CURRENT_A, STATION_MAX_CURRENT_A);
      if (current == null) {
        return res.status(400).json({
          success: false,
          message: `default_charge_current_a deve ser inteiro entre ${STATION_MIN_CURRENT_A} e ${STATION_MAX_CURRENT_A}.`,
        });
      }
      updates.default_charge_current_a = String(current);
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ success: false, message: "Nenhuma configuracao valida enviada." });
    }

    await systemSettingsRepo.setMany(updates);
    const settings = await getSystemSettings();
    return res.json({ ok: true, success: true, settings });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao salvar configuracoes", error);
  }
});

app.post("/api/admin/stations", requireAuth, requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const name = String(body.name || "").trim();
    const tuyaDeviceId = String(body.tuya_device_id || "").trim();
    const locationLabel = body.location_label == null ? null : String(body.location_label).trim();
    const defaultChargeCurrentA = await getDefaultChargeCurrentA();
    const maxCurrentA = body.max_current_a == null
      ? defaultChargeCurrentA
      : parseIntegerInRange(body.max_current_a, STATION_MIN_CURRENT_A, STATION_MAX_CURRENT_A);
    const isActive = body.is_active !== false;

    if (!name) return res.status(400).json({ success: false, message: "name e obrigatorio." });
    if (!tuyaDeviceId) return res.status(400).json({ success: false, message: "tuya_device_id e obrigatorio." });
    if (maxCurrentA == null) {
      return res.status(400).json({
        success: false,
        message: `max_current_a invalido. Use inteiro entre ${STATION_MIN_CURRENT_A} e ${STATION_MAX_CURRENT_A}.`,
      });
    }
    if (Object.prototype.hasOwnProperty.call(body, "is_active") && typeof body.is_active !== "boolean") {
      return res.status(400).json({ success: false, message: "is_active deve ser boolean." });
    }

    const station = await stationsRepo.create({
      name,
      location_label: locationLabel,
      tuya_device_id: tuyaDeviceId,
      max_current_a: maxCurrentA,
      is_active: isActive,
    });

    cacheStation(station);
    return res.status(201).json({ success: true, station });
  } catch (error) {
    if (error?.code === "DUPLICATE_TUYA_DEVICE") {
      return res.status(409).json({ success: false, message: "tuya_device_id ja cadastrado." });
    }
    return sendErrorResponse(res, 500, "Erro ao criar estacao", error);
  }
});

app.patch("/api/admin/stations/:id", requireAuth, requireAdmin, async (req, res) => {
  try {
    const stationId = parsePositiveInt(req.params.id);
    if (!stationId) return res.status(400).json({ success: false, message: "id invalido." });

    const body = req.body || {};
    const payload = {};

    if (Object.prototype.hasOwnProperty.call(body, "name")) {
      payload.name = String(body.name || "").trim();
      if (!payload.name) return res.status(400).json({ success: false, message: "name e obrigatorio." });
    }
    if (Object.prototype.hasOwnProperty.call(body, "location_label")) {
      payload.location_label = body.location_label == null ? null : String(body.location_label).trim();
    }
    if (Object.prototype.hasOwnProperty.call(body, "tuya_device_id")) {
      payload.tuya_device_id = String(body.tuya_device_id || "").trim();
      if (!payload.tuya_device_id) {
        return res.status(400).json({ success: false, message: "tuya_device_id e obrigatorio." });
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, "max_current_a")) {
      const maxCurrentA = parseIntegerInRange(body.max_current_a, STATION_MIN_CURRENT_A, STATION_MAX_CURRENT_A);
      if (maxCurrentA == null) {
        return res.status(400).json({
          success: false,
          message: `max_current_a invalido. Use inteiro entre ${STATION_MIN_CURRENT_A} e ${STATION_MAX_CURRENT_A}.`,
        });
      }
      payload.max_current_a = maxCurrentA;
    }
    if (Object.prototype.hasOwnProperty.call(body, "is_active")) {
      if (typeof body.is_active !== "boolean") {
        return res.status(400).json({ success: false, message: "is_active deve ser boolean." });
      }
      payload.is_active = body.is_active;
    }

    const station = Object.prototype.hasOwnProperty.call(payload, "is_active") && Object.keys(payload).length === 1
      ? await stationsRepo.setActive(stationId, payload.is_active)
      : await stationsRepo.update(stationId, payload);

    if (!station) return res.status(404).json({ success: false, message: "Estacao nao encontrada." });
    cacheStation(station);
    return res.json({ success: true, station });
  } catch (error) {
    if (error?.code === "DUPLICATE_TUYA_DEVICE") {
      return res.status(409).json({ success: false, message: "tuya_device_id ja cadastrado." });
    }
    return sendErrorResponse(res, 500, "Erro ao atualizar estacao", error);
  }
});

app.get("/api/admin/users", requireAuth, requireAdmin, async (req, res) => {
  try {
    const status = req.query.status == null || req.query.status === ""
      ? null
      : normalizeApprovalStatus(req.query.status);
    const role = req.query.role == null || req.query.role === ""
      ? null
      : normalizeUserRole(req.query.role);
    const q = req.query.q == null ? "" : String(req.query.q).trim();
    const limit = Math.min(
      parsePositiveInt(req.query.limit) ?? USER_LIST_DEFAULT_LIMIT,
      USER_LIST_MAX_LIMIT
    );
    const offset = parseNonNegativeInt(req.query.offset) ?? 0;

    if (req.query.status && !status) {
      return res.status(400).json({ success: false, message: "status invalido. Use pending|approved|rejected." });
    }
    if (req.query.role && !role) {
      return res.status(400).json({ success: false, message: "role invalido. Use morador|visitante." });
    }

    const result = await usersRepo.listAdminUsers({
      status,
      role,
      q,
      limit,
      offset,
    });

    return res.json({
      success: true,
      users: result.users,
      total: result.total,
      limit,
      offset,
    });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao listar usuarios", error);
  }
});

app.patch("/api/admin/users/:id", requireAuth, requireAdmin, async (req, res) => {
  try {
    const userId = parsePositiveInt(req.params.id);
    if (!userId) return res.status(400).json({ success: false, message: "id invalido." });

    const body = req.body || {};
    const payload = {};

    if (Object.prototype.hasOwnProperty.call(body, "name")) {
      const name = String(body.name || "").trim();
      if (!name) return res.status(400).json({ success: false, message: "name e obrigatorio." });
      payload.name = name;
    }

    if (Object.prototype.hasOwnProperty.call(body, "role")) {
      const role = normalizeUserRole(body.role);
      if (!role) {
        return res.status(400).json({ success: false, message: "role invalido. Use morador|visitante." });
      }
      payload.role = role;
    }

    if (Object.prototype.hasOwnProperty.call(body, "approval_status")) {
      const approvalStatus = normalizeApprovalStatus(body.approval_status);
      if (!approvalStatus) {
        return res.status(400).json({ success: false, message: "approval_status invalido. Use pending|approved|rejected." });
      }
      payload.approval_status = approvalStatus;
    }

    if (Object.prototype.hasOwnProperty.call(body, "is_admin")) {
      if (typeof body.is_admin !== "boolean") {
        return res.status(400).json({ success: false, message: "is_admin deve ser boolean." });
      }
      if (req.user.id === userId && body.is_admin === false) {
        return res.status(400).json({ success: false, message: "Voce nao pode remover seu proprio acesso de administrador." });
      }
      payload.is_admin = body.is_admin;
    }

    const user = await usersRepo.updateAdminUser(userId, payload);
    if (!user) return res.status(404).json({ success: false, message: "Usuario nao encontrado." });

    return res.json({
      success: true,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        is_admin: user.is_admin === true,
        approval_status: user.approval_status,
        created_at: user.created_at,
        last_login_at: user.last_login_at,
      },
    });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao atualizar usuario", error);
  }
});

app.get("/api/admin/users/:id/addresses", requireAuth, requireAdmin, async (req, res) => {
  try {
    const userId = parsePositiveInt(req.params.id);
    if (!userId) return res.status(400).json({ success: false, message: "user id invalido." });

    const user = await usersRepo.findById(userId);
    if (!user) return res.status(404).json({ success: false, message: "Usuario nao encontrado." });

    const addresses = await ensureUserHasAddresses(user);
    return res.json({
      success: true,
      addresses,
    });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao listar enderecos do usuario", error);
  }
});

app.post("/api/admin/users/:id/addresses", requireAuth, requireAdmin, async (req, res) => {
  try {
    const userId = parsePositiveInt(req.params.id);
    if (!userId) return res.status(400).json({ success: false, message: "user id invalido." });

    const user = await usersRepo.findById(userId);
    if (!user) return res.status(404).json({ success: false, message: "Usuario nao encontrado." });

    const { payload, error } = parseAddressPayload(req.body || {}, { requireLabel: true });
    if (error) return res.status(400).json({ success: false, message: error });

    const address = await addressesRepo.createForUser(userId, payload);
    return res.status(201).json({ success: true, address });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao criar endereco do usuario", error);
  }
});

app.patch("/api/admin/addresses/:id", requireAuth, requireAdmin, async (req, res) => {
  try {
    const addressId = parsePositiveInt(req.params.id);
    if (!addressId) return res.status(400).json({ success: false, message: "id invalido." });

    const { payload, error } = parseAddressPayload(req.body || {});
    if (error) return res.status(400).json({ success: false, message: error });

    const address = await addressesRepo.updateById(addressId, payload);
    if (!address) return res.status(404).json({ success: false, message: "Endereco nao encontrado." });

    return res.json({ success: true, address });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao atualizar endereco", error);
  }
});

app.delete("/api/admin/addresses/:id", requireAuth, requireAdmin, async (req, res) => {
  try {
    const addressId = parsePositiveInt(req.params.id);
    if (!addressId) return res.status(400).json({ success: false, message: "id invalido." });

    const deleted = await addressesRepo.deleteById(addressId);
    if (!deleted) return res.status(404).json({ success: false, message: "Endereco nao encontrado." });

    return res.json({ success: true });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao remover endereco", error);
  }
});

async function safeSwitchOff(deviceId) {
  try {
    await sendCommands(deviceId, [{ code: "switch", value: false }]);
  } catch (_error) {
    // no-op
  }
}

async function runStartCommands(station) {
  const deviceId = station.tuya_device_id;
  const currentA = Number.isInteger(station.max_current_a) && station.max_current_a > 0
    ? station.max_current_a
    : 32;

  await safeSwitchOff(deviceId);
  await sleep(300);
  await sendCommands(deviceId, [{ code: "work_mode", value: "charge_now" }]);
  await sleep(200);
  await sendCommands(deviceId, [{ code: "charge_cur_set", value: currentA }]);
  await sleep(200);
  await sendCommands(deviceId, [{ code: "switch", value: true }]);

  let started = false;
  let lastStatus = null;
  let lastFlow = null;
  for (let i = 0; i < 30; i += 1) {
    await sleep(1000);
    lastStatus = await getDeviceShadow(deviceId);
    const workState = findDp(lastStatus, "work_state")?.value;
    const sw = findDp(lastStatus, "switch")?.value;
    lastFlow = hasEffectiveChargingFlow(lastStatus);
    if ((workState === "charger_charging" || sw === true) && lastFlow.ok) {
      started = true;
      break;
    }
  }
  return { started, lastStatus, lastFlow };
}

async function runStopPolling(station) {
  const deviceId = station.tuya_device_id;
  await safeSwitchOff(deviceId);

  let lastStatus = null;
  let lastOnceKwh = null;
  let stableCount = 0;

  for (let i = 0; i < 60; i += 1) {
    await sleep(1000);
    lastStatus = await getDeviceShadow(deviceId);

    const sw = findDp(lastStatus, "switch")?.value;
    const workState = findDp(lastStatus, "work_state")?.value;
    const powerKw = pickPowerKwFromStatus(lastStatus);
    const onceRaw = readDpNumber(lastStatus, "charge_energy_once");
    const onceKwh = onceRaw == null ? null : onceRaw / 100;

    const stoppedState = sw === false && (
      workState === "charger_end" ||
      workState === "charger_free" ||
      workState === "charger_wait" ||
      workState === "charger_idle"
    );
    const stopped = stoppedState || (powerKw != null && powerKw <= 0.05);

    if (!stopped || onceKwh == null) continue;

    if (lastOnceKwh == null) {
      lastOnceKwh = onceKwh;
      continue;
    }

    const delta = Math.abs(onceKwh - lastOnceKwh);
    stableCount = (delta === 0 || delta < 0.01) ? stableCount + 1 : 0;
    lastOnceKwh = onceKwh;

    if (stableCount >= 1) break;
  }

  if (!lastStatus) {
    lastStatus = await getDeviceShadow(deviceId);
  }
  return lastStatus;
}

async function finalizeSessionAsFailed(session, message) {
  failedStarts.set(session.id, message);
  try {
    await sessionsRepo.finishSession(session.id, {
      status: "failed",
      end_time: new Date(),
      needs_review: true,
      notes: message,
    });
    failedStarts.delete(session.id);
    forgetSession(session);
  } catch (error) {
    appLogger.warn({ err: error, session_id: session.id }, 'Falha ao registrar início malsucedido; será tentado novamente.');
  }
}

async function startSessionFlow({ userId, addressId, station }) {
  const statusBefore = await getDeviceShadow(station.tuya_device_id);
  const totalRawBefore = readDpNumber(statusBefore, "forward_energy_total");
  const tariffPerKwh = await getTariffPerKwh();

  const session = await sessionsRepo.createRunning({
    user_id: userId,
    address_id: addressId,
    station_id: station.id,
    start_energy_total: scale2ToKwh(totalRawBefore),
    tariff_per_kwh: tariffPerKwh,
  });

  cacheSession(session);
  startingSessions.add(session.id);
  try {
    await persistEnergyReading(session.id, statusBefore, 'start');
    const { started, lastStatus, lastFlow } = await runStartCommands(station);
    if (lastStatus) await persistEnergyReading(session.id, lastStatus, 'start_confirmed');
    if (!started) {
      await safeSwitchOff(station.tuya_device_id);
      const diag = diagnoseStartFailure(lastStatus);
      await finalizeSessionAsFailed(session, diag.reasonMessage);
      return {
        success: false,
        statusCode: 409,
        body: {
          success: false,
          message: diag.reasonMessage,
          reasonCode: diag.reasonCode,
          currentA: lastFlow?.currentA != null ? round2(lastFlow.currentA) : null,
          powerKw: lastFlow?.powerKw != null ? round2(lastFlow.powerKw) : null,
          sessionId: session.id,
        },
      };
    }

    return {
      success: true,
      body: { success: true, message: "Sessao iniciada com sucesso.", sessionId: session.id },
    };
  } catch (error) {
    await safeSwitchOff(station.tuya_device_id);
    await finalizeSessionAsFailed(session, `Falha ao enviar comandos Tuya: ${String(error.message || error)}`);
    throw error;
  } finally {
    startingSessions.delete(session.id);
  }
}

async function startSessionAsAdmin(body) {
  const userId = parsePositiveInt(body?.user_id) ?? parsePositiveInt(body?.userId);
  const stationId = parsePositiveInt(body?.station_id);
  const reqAddressId = parsePositiveInt(body?.address_id);

  if (!userId) {
    return {
      ok: false,
      statusCode: 400,
      body: { success: false, message: "user_id e obrigatorio." },
    };
  }
  if (!stationId) {
    return {
      ok: false,
      statusCode: 400,
      body: { success: false, message: "station_id e obrigatorio." },
    };
  }

  const user = await usersRepo.findById(userId);
  if (!user) {
    return {
      ok: false,
      statusCode: 404,
      body: { success: false, message: "Usuario nao encontrado." },
    };
  }

  const station = await getStationForOperation(stationId, true);
  if (!station) {
    return {
      ok: false,
      statusCode: 404,
      body: { success: false, message: "Estacao nao encontrada ou inativa." },
    };
  }

  let address = null;
  if (reqAddressId) {
    address = await addressesRepo.getByIdForUser(reqAddressId, userId);
    if (!address) {
      return {
        ok: false,
        statusCode: 400,
        body: { success: false, message: "address_id nao pertence ao usuario informado." },
      };
    }
  } else {
    const addresses = await addressesRepo.listByUser(userId);
    address = addresses.find((item) => item.is_default) || null;
    if (!address) {
      return {
        ok: false,
        statusCode: 400,
        body: { success: false, message: "Usuario sem endereco cadastrado/default." },
      };
    }
  }

  const userRunning = await sessionsRepo.getRunningByUser(userId);
  if (userRunning) {
    return {
      ok: false,
      statusCode: 409,
      body: { success: false, message: "Usuario ja possui sessao ativa." },
    };
  }

  let started;
  try {
    started = await startSessionFlow({ userId, addressId: address.id, station });
  } catch (error) {
    if (isUniqueRunningByStation(error)) {
      return {
        ok: false,
        statusCode: 409,
        body: { success: false, message: "Estacao ocupada" },
      };
    }
    if (isUniqueRunningByUser(error)) {
      return {
        ok: false,
        statusCode: 409,
        body: { success: false, message: "Usuario ja possui sessao ativa." },
      };
    }
    throw error;
  }

  if (!started.success) {
    return {
      ok: false,
      statusCode: started.statusCode,
      body: started.body,
    };
  }

  return {
    ok: true,
    statusCode: 200,
    body: {
      ...started.body,
      message: "Sessao iniciada (admin).",
      user_id: userId,
      address_id: address.id,
      station_id: station.id,
    },
  };
}

function computeNeedsReview(energyOnce, energyFromTotal, energyKwh) {
  if (energyKwh == null || energyKwh < 0) return true;
  if (energyOnce == null || energyFromTotal == null) return false;
  const diff = Math.abs(energyOnce - energyFromTotal);
  return diff > Math.max(0.15, energyKwh * 0.2);
}

async function persistEnergyReading(sessionId, status, source = 'watchdog') {
  if (!status) return;
  const codes = ['forward_energy_total', 'charge_energy_once', 'phase_a', 'phase_b', 'phase_c', 'power_total', 'work_state', 'charge_status', 'charging_state', 'switch', 'connection_state'];
  const raw = {};
  for (const code of codes) { const dp = findDp(status, code); if (dp) raw[code] = { value: dp.value, time: dp.time ?? null }; }
  const sample = source === 'watchdog' ? JSON.stringify(raw) : null;
  if (sample != null && (sample === '{}' || lastWatchdogReading.get(sessionId) === sample)) return;
  const phase = decodePhase(status);
  const workState = findDp(status, 'work_state')?.value ?? null;
  await energyReadingsRepo.record(sessionId, {
    observed_at: phase?.observedAt || new Date().toISOString(),
    source,
    total_kwh: scale2ToKwh(readDpNumber(status, 'forward_energy_total')),
    once_kwh: scale2ToKwh(readDpNumber(status, 'charge_energy_once')),
    power_kw: phase?.observedAt ? measuredTotalPowerKw(status) ?? phase.powerKw : null,
    current_a: pickCurrentAFromStatus(status),
    voltage_v: phase?.voltageV ?? null,
    work_state: workState,
    charging: isActivelyCharging(workState, findDp(status, 'switch')?.value),
    raw_fields: raw,
  });
  if (sample != null) lastWatchdogReading.set(sessionId, sample);
}

async function recoverHistoricalReadings(session, station, endTime = Date.now()) {
  const startTime = Math.max(new Date(session.start_time).getTime(), endTime - 48 * 60 * 60 * 1000);
  for (const code of ['phase_a', 'forward_energy_total']) {
    const response = await getDeviceLogs(station.tuya_device_id, { code, startTime, endTime, size: 100 });
    for (const entry of extractDeviceLogs(response)) {
      const time = Number(entry.event_time);
      if (!Number.isFinite(time) || time < startTime || time > endTime) continue;
      const status = { result: [{ code, value: entry.value, time }] };
      const phase = decodePhase(status);
      await energyReadingsRepo.record(session.id, {
        observed_at: new Date(time).toISOString(), source: 'tuya_history',
        total_kwh: code === 'forward_energy_total' ? scale2ToKwh(entry.value) : null,
        once_kwh: null, power_kw: phase?.powerKw ?? null, current_a: phase?.currentA ?? null,
        voltage_v: phase?.voltageV ?? null, work_state: null,
        charging: phase?.powerKw > 0.1, raw_fields: { [code]: { value: entry.value, time } },
      });
    }
  }
}

async function stopSessionFlow({ running, station, finalStatus: suppliedFinalStatus = null, detectedAt = new Date() }) {
  const finalStatus = suppliedFinalStatus || await runStopPolling(station);
  await persistEnergyReading(running.id, finalStatus, 'end');
  let readings = await energyReadingsRepo.list(running.id);
  const previous = readings.filter((reading) => reading.source !== 'end').slice(-1)[0];
  const monitoringGap = !previous || detectedAt - new Date(previous.observed_at).getTime() > config.energyValidation.maxGapSeconds * 1000;
  let verifiedEnd = null;
  if (suppliedFinalStatus && monitoringGap) {
    try {
      await recoverHistoricalReadings(running, station, detectedAt.getTime());
      readings = await energyReadingsRepo.list(running.id);
      const logs = extractDeviceLogs(await getDeviceLogs(station.tuya_device_id, {
        code: 'work_state', startTime: new Date(running.start_time).getTime(), endTime: detectedAt.getTime(),
      })).filter((entry) => Number.isFinite(Number(entry.event_time)) && Number(entry.event_time) >= new Date(running.start_time).getTime())
        .sort((a, b) => Number(b.event_time) - Number(a.event_time));
      if (['charger_end', 'charger_finish', 'charger_finished'].includes(logs[0]?.value)) verifiedEnd = new Date(Number(logs[0].event_time));
    } catch (error) { appLogger.warn({ session_id: running.id }, 'Historico Tuya indisponivel para confirmar termino.'); }
  }

  const energyOnce = (() => {
    const raw = readDpNumber(finalStatus, "charge_energy_once");
    return raw == null ? null : raw / 100;
  })();
  const endEnergyTotal = scale2ToKwh(readDpNumber(finalStatus, "forward_energy_total"));
  const startEnergyTotal = toFiniteNumber(running.start_energy_total);
  const energyFromTotal = startEnergyTotal != null && endEnergyTotal != null && endEnergyTotal >= startEnergyTotal
    ? endEnergyTotal - startEnergyTotal
    : null;

  const energyKwh = energyFromTotal != null ? energyFromTotal : energyOnce;
  const energySource = energyFromTotal != null ? "total_delta" : (energyOnce != null ? "once" : null);
  const explicitEnd = detectExplicitChargingEnd(finalStatus);
  const signalTime = explicitEnd ? Number(findDp(finalStatus, explicitEnd.code)?.time) : NaN;
  const timestampedEnd = Number.isFinite(signalTime) && signalTime >= new Date(running.start_time).getTime() && signalTime <= detectedAt.getTime()
    ? new Date(signalTime) : null;
  const endTime = suppliedFinalStatus ? timestampedEnd || verifiedEnd || (monitoringGap ? null : detectedAt) : new Date();
  const durationSeconds = endTime ? Math.max(0, Math.floor((endTime - new Date(running.start_time)) / 1000)) : null;
  const tariff = running.tariff_per_kwh ?? await getTariffPerKwh();
  const priceCalculated = energyKwh != null ? round2(energyKwh * tariff) : null;
  const needsReview = computeNeedsReview(energyOnce, energyFromTotal, energyKwh);
  const patch = {
    status: "done",
    end_time: endTime,
    duration_seconds: durationSeconds,
    end_energy_total: endEnergyTotal,
    energy_once: energyOnce,
    energy_kwh: energyKwh,
    energy_source: energySource,
    needs_review: needsReview,
    tariff_per_kwh: tariff,
    price_calculated: priceCalculated,
  };

  if (running.auto_end_note) {
    patch.notes = appendSessionNote(running.notes, running.auto_end_note);
  }

  const endTimeSource = timestampedEnd ? 'tuya_event' : verifiedEnd ? 'tuya_history' : endTime ? 'detection_estimate' : 'unknown';
  let validation = { status: 'pending', proposed_kwh: energyFromTotal, end_detected_at: (suppliedFinalStatus ? detectedAt : endTime).toISOString(), end_time_source: endTimeSource, end_time_uncertain: !endTime || endTimeSource === 'detection_estimate', reconciled_kwh: null };
  reconciliationQueue.set(running.id, Date.now() + RECONCILIATION_DELAY_MS);
  const finished = await pgDb.withTransaction(async (tx) => {
    const [latest] = await tx.query('SELECT tariff_per_kwh FROM sessions WHERE id=$1 FOR UPDATE', [running.id]);
    const appliedTariff = latest?.tariff_per_kwh ?? tariff;
    const result = await sessionsRepo.finishSession(running.id, { ...patch, tariff_per_kwh: appliedTariff, reconciliation: validation, energy_kwh: energyFromTotal, price_calculated: energyFromTotal == null ? null : round2(energyFromTotal * Number(appliedTariff)), needs_review: true }, tx);
    if (result) {
      await energyReadingsRepo.audit(running.id, null, 'physical_end', {}, validation, 'Encerramento registrado; aguardando conciliação.', tx);
    }
    return result;
  });
  forgetSession(running);
  if (!finished) return null;
  try {
    validation = { ...reconcile({ ...running, ...patch }, readings, config.energyValidation), end_detected_at: validation.end_detected_at, end_time_source: endTimeSource, end_time_uncertain: validation.end_time_uncertain, last_attempt_at: new Date().toISOString() };
    await reviseEnergy(running.id, null, { reconciliation: validation }, 'Encerramento detectado e fontes comparadas.');
    if (!needsReconciliation(validation)) reconciliationQueue.delete(running.id);
  } catch (error) {
    appLogger.warn({ session_id: running.id }, 'Sessão encerrada; conciliação ficará pendente para nova tentativa.');
    validation = { status: 'pending', reconciled_kwh: null, proposed_kwh: energyFromTotal };
  }

  return {
    sessionId: running.id,
    duration_seconds: durationSeconds,
    end_energy_total: endEnergyTotal,
    energy_once: energyOnce,
    energy_kwh: validation.reconciled_kwh ?? validation.proposed_kwh,
    reconciliation: validation,
    energy_source: energySource,
    needs_review: validation.status !== 'validated',
    price_calculated: (validation.reconciled_kwh ?? validation.proposed_kwh) == null ? null : round2((validation.reconciled_kwh ?? validation.proposed_kwh) * (finished.tariff_per_kwh ?? tariff)),
    end_work_state: findDp(finalStatus, "work_state")?.value || null,
    end_connection_state: findDp(finalStatus, "connection_state")?.value || null,
  };
}

async function reviseEnergy(sessionId, actorId, patch, reason) {
  try {
    return await energyReadingsRepo.revise(sessionId, actorId, patch, reason);
  } finally {
    if (patch.reconciliation?.status === 'validated') adminPush.wake();
  }
}

async function buildLivePayload(stationId) {
  const station = await getStationForOperation(stationId, true);
  if (!station) return null;
  const [tariffPerKwh, online] = await Promise.all([
    getTariffPerKwh(),
    getDeviceOnline(station.tuya_device_id).catch(() => null),
  ]);

  let status = null;
  let telemetryError = null;

  try {
    if (online !== false) status = await getDeviceShadow(station.tuya_device_id);
  } catch (error) {
    telemetryError = String(error?.message || error);
  }

  const workState = findDp(status, "work_state")?.value || null;
  const connectionState = findDp(status, "connection_state")?.value || null;
  const sw = findDp(status, "switch")?.value ?? false;
  const charging = isActivelyCharging(workState, sw);
  const vehicleConnected = vehicleConnection(connectionState, workState);
  const currentSet = readDpNumber(status, "charge_cur_set");
  const totalKwh = scale2ToKwh(readDpNumber(status, "forward_energy_total"));
  const totalKwhRounded = totalKwh != null ? round2(totalKwh) : null;
  const phaseA = decodePhase(status);
  const measuredPower = measuredTotalPowerKw(status);
  const currentA = pickCurrentAFromStatus(status);
  let totalPowerTrendKw = null;
  let phaseDetectionError = null;
  try {
    if (measuredPower == null) totalPowerTrendKw = await resolveTotalPowerTrend(station.tuya_device_id, charging);
  } catch (error) {
    phaseDetectionError = String(error?.message || error);
  }

  const phasePowerKw = phaseA?.powerKw ?? null;
  const powerRatio = phasePowerKw > 0 && totalPowerTrendKw > 0
    ? totalPowerTrendKw / phasePowerKw
    : null;
  const measuredPhaseCount = measuredPower == null ? null : ["phase_a", "phase_b", "phase_c"].map(code => decodePhase(status, code))
    .filter(phase => phase?.powerKw > 0).length || null;
  const detectedPhaseCount = measuredPhaseCount ?? (powerRatio != null && powerRatio >= 2 && powerRatio <= 4.5
    ? 3
    : (powerRatio != null && powerRatio >= 0.5 && powerRatio < 2 ? 1 : null));
  const phaseDetectionSource = measuredPhaseCount ? "phase_measurements" : detectedPhaseCount ? "energy_total_trend" : null;
  let powerKw = measuredPower ?? (phasePowerKw != null
    ? phasePowerKw * (detectedPhaseCount || 1)
    : pickPowerKwFromStatus(status));

  const running = await sessionsRepo.getRunningByStation(station.id);
  let runningSession = null;
  let sessionEnergyKwh = null;
  let sessionEnergySource = null;
  let sessionStartedAt = null;
  let sessionEnergyError = null;

  if (running) {
    const elapsedSeconds = calcElapsedSeconds(running.start_time);
    const startTotal = toFiniteNumber(running.start_energy_total);
    const kwhEstimated = startTotal != null && totalKwh != null ? Math.max(0, totalKwh - startTotal) : null;
    sessionEnergyKwh = kwhEstimated;
    sessionEnergySource = sessionEnergyKwh != null ? "delta_total" : (startTotal == null ? "missing_start_total" : null);
    sessionStartedAt = running.start_time;

    if ((powerKw == null || powerKw <= 0) && kwhEstimated != null) {
      const estimatedPower = estimatePowerKwFromSession(kwhEstimated, elapsedSeconds);
      if (estimatedPower != null) powerKw = estimatedPower;
    }

    runningSession = {
      session_id: running.id,
      user_id: running.user_id,
      start_time: running.start_time,
      elapsed_seconds: elapsedSeconds,
      kwh_estimated: kwhEstimated != null ? round2(kwhEstimated) : null,
      session_energy_kwh: sessionEnergyKwh != null ? round2(sessionEnergyKwh) : null,
      session_energy_source: sessionEnergySource,
      price_estimated: kwhEstimated != null ? round2(kwhEstimated * (running.tariff_per_kwh ?? tariffPerKwh)) : null,
    };
  } else {
    try {
      const externalSession = await resolveExternalSessionEnergy(
        station.tuya_device_id,
        totalKwh,
        charging
      );
      sessionEnergyKwh = externalSession.energyKwh;
      sessionEnergySource = externalSession.source;
      sessionStartedAt = externalSession.startedAt;
    } catch (error) {
      sessionEnergyError = String(error?.message || error);
    }
  }

  const liveSessionEnergyKwh = sessionEnergyKwh != null ? round2(sessionEnergyKwh) : null;

  return {
    success: true,
    online,
    telemetry_unavailable: telemetryError != null,
    telemetry_error: telemetryError,
    station: {
      id: station.id,
      name: station.name,
      location_label: station.location_label,
      max_current_a: station.max_current_a,
    },
    telemetry: {
      charging,
      vehicle_connected: vehicleConnected,
      work_state: workState,
      connection_state: connectionState,
      switch: sw,
      power_kw: powerKw != null ? round2(powerKw) : null,
      phase_power_kw: phaseA?.powerKw != null ? round2(phaseA.powerKw) : null,
      voltage_v: phaseA?.voltageV != null ? round2(phaseA.voltageV) : null,
      current_a: currentA != null ? round2(currentA) : null,
      detected_phase_count: detectedPhaseCount,
      phase_detection_ratio: powerRatio != null ? round2(powerRatio) : null,
      phase_detection_source: phaseDetectionSource,
      phase_detection_error: phaseDetectionError,
      total_power_trend_kw: totalPowerTrendKw != null ? round2(totalPowerTrendKw) : null,
      observed_at: phaseA?.observedAt || null,
      current_set_a: currentSet != null ? currentSet : null,
      total_kwh: totalKwhRounded,
      live_session_energy_kwh: liveSessionEnergyKwh,
      live_session_started_at: sessionStartedAt,
      live_session_energy_source: sessionEnergySource,
      live_session_energy_error: sessionEnergyError,
      session_energy_kwh: liveSessionEnergyKwh,
      state_label: pickChargerStateLabel(workState, sw),
    },
    running_session: runningSession,
    charging,
    vehicleConnected,
    workState,
    connectionState,
    switch: sw,
    powerKw: powerKw != null ? round2(powerKw) : null,
    phasePowerKw: phaseA?.powerKw != null ? round2(phaseA.powerKw) : null,
    voltageV: phaseA?.voltageV != null ? round2(phaseA.voltageV) : null,
    currentA: currentA != null ? round2(currentA) : null,
    phaseCount: detectedPhaseCount,
    phaseDetectionRatio: powerRatio != null ? round2(powerRatio) : null,
    phaseDetectionSource,
    phaseDetectionError,
    totalPowerTrendKw: totalPowerTrendKw != null ? round2(totalPowerTrendKw) : null,
    telemetryObservedAt: phaseA?.observedAt || null,
    currentSetA: currentSet != null ? currentSet : null,
    totalKwh: totalKwhRounded,
    energy_total_kwh: totalKwhRounded,
    liveSessionEnergyKwh,
    liveSessionEnergyLabel: charging ? "Energia da carga atual" : "Energia da carga",
    liveSessionStartedAt: sessionStartedAt,
    liveSessionEnergySource: sessionEnergySource,
    liveSessionEnergyError: sessionEnergyError,
    deviceSessionEnergyKwh: liveSessionEnergyKwh,
    deviceSessionEnergyLabel: charging ? "Energia da carga atual" : "Energia da carga",
    session_active: running != null,
    session_id: running?.id || null,
    session_start_time: running?.start_time || null,
    session_energy_kwh: liveSessionEnergyKwh,
    session_energy_source: sessionEnergySource,
    stateLabel: pickChargerStateLabel(workState, sw),
    sessionId: runningSession?.session_id || null,
    elapsedSeconds: runningSession?.elapsed_seconds || 0,
    kwhEstimated: runningSession?.kwh_estimated ?? null,
    priceEstimated: runningSession?.price_estimated ?? null,
    runningSession,
  };
}

async function detectExternalSession(station, status) {
  const workState = findDp(status, "work_state")?.value || null;
  const sw = findDp(status, "switch")?.value ?? false;
  if (!isActivelyCharging(workState, sw)) return;
  const timestamps = ['phase_a', 'power_total', 'forward_energy_total', 'work_state']
    .map(code => Number(findDp(status, code)?.time)).filter(time => Number.isFinite(time) && time > 0);
  if (timestamps.length && Date.now() - Math.max(...timestamps) > 120000) return;

  const totalKwh = scale2ToKwh(readDpNumber(status, "forward_energy_total"));
  const external = await resolveExternalSessionEnergy(
    station.tuya_device_id,
    totalKwh,
    true
  );
  if (external.energyKwh == null || !external.startedAt || totalKwh == null) return;
  if (recordedExternalStarts.get(station) === external.startedAt) return;
  if (external.energyKwh === 0 && !hasEffectiveChargingFlow(status).ok) return;

  const existing = await sessionsRepo.getRunningByStation(station.id);
  if (existing) {
    cacheSession(existing);
    return;
  }

  const startEnergyTotal = Math.max(0, totalKwh - external.energyKwh);
  const duplicate = await sessionsRepo.findExternalNearStart({
    station_id: station.id,
    start_time: external.startedAt,
  });
  if (duplicate) {
    recordedExternalStarts.set(station, external.startedAt);
    appLogger.info({
      existing_session_id: duplicate.id,
      station_id: station.id,
      start_time: external.startedAt,
    }, "[watchdog] Carga externa ja registrada; ignorando duplicata.");
    return;
  }

  const recovered = await sessionsRepo.recoverRecentlyEndedProgramSession({
    station_id: station.id,
    start_time: external.startedAt,
    start_energy_total: startEnergyTotal,
  });
  if (recovered) {
    cacheSession(recovered);
    reconciliationQueue.delete(recovered.id);
    appLogger.info({
      session_id: recovered.id,
      station_id: station.id,
      start_time: recovered.start_time,
    }, "[watchdog] Sessao iniciada pelo programa foi reaberta; carga nao sera registrada como externa.");
    return;
  }

  const tariffPerKwh = await getTariffPerKwh();
  const session = await sessionsRepo.createRunning({
    user_id: null,
    address_id: null,
    station_id: station.id,
    start_time: external.startedAt,
    start_energy_total: startEnergyTotal,
    tariff_per_kwh: tariffPerKwh,
    origin: "external",
    authorization_method: "unknown",
    detected_at: new Date(),
    notes: "Carga externa detectada automaticamente. Metodo de autorizacao nao informado pela Tuya.",
  });

  cacheSession(session);
  recordedExternalStarts.set(station, external.startedAt);
  appLogger.info({
    session_id: session.id,
    station_id: station.id,
    start_time: external.startedAt,
  }, "[watchdog] Carga externa registrada automaticamente.");
}

async function runSessionWatchdogTick() {
  if (sessionWatchdogRunning) return;
  sessionWatchdogRunning = true;

  try {
    if (!monitoringLoaded) {
      if (Date.now() < loadMonitoringAfter) return;
      loadMonitoringAfter = Date.now() + 60000;
      await loadMonitoring();
    }

    const stations = new Map([...monitoredStations].filter(([, station]) => station.is_active));
    for (const [key, session] of monitoredSessions) {
      const station = monitoredStations.get(key) || session.station;
      if (station?.tuya_device_id) stations.set(key, station);
    }

    await Promise.all([...stations].map(async ([key, station]) => {
      const session = monitoredSessions.get(key);
      let status;
      try {
        status = await getDeviceShadow(station.tuya_device_id);
        const workState = findDp(status, "work_state")?.value;
        if (workState && !isActivelyCharging(workState, findDp(status, "switch")?.value)) {
          externalSessionBaselineCache.delete(station.tuya_device_id);
        }
        if (station.is_active && monitoredStations.get(key) === station) await observePushSafely(station.id, status);
      } catch (error) {
        appLogger.warn({ err: error, station_id: station.id }, '[watchdog] Falha ao consultar Tuya.');
      }

      try {
        let running = monitoredSessions.get(key);
        // A request may have changed the station or session while Tuya was queried.
        if (session?.id !== running?.id || (monitoredStations.has(key) && monitoredStations.get(key) !== station)) return;
        if (!running && status && station.is_active) {
          await detectExternalSession(station, status);
          running = monitoredSessions.get(key);
        }
        if (!running || startingSessions.has(running.id)) return;
        if (failedStarts.has(running.id)) {
          await finalizeSessionAsFailed(running, failedStarts.get(running.id));
          return;
        }
        if (!pendingEnds.has(running.id)) {
          if (!status) return;
          const detection = didChargingEnd(status, runningSessionMonitor.get(running.id), running);
          runningSessionMonitor.set(running.id, detection);
          if (!detection.ended) {
            await persistEnergyReading(running.id, status);
            return;
          }
          pendingEnds.set(running.id, {
            status, detectedAt: new Date(),
            note: `auto-ended: car reached full / charger reported finished (${detection.reason})`,
          });
        }

        const latest = await sessionsRepo.getRunningByStation(station.id);
        if (latest?.id !== running.id) {
          forgetSession(running);
          if (latest && !monitoredSessions.has(key)) cacheSession(latest);
          return;
        }
        const end = pendingEnds.get(running.id);
        if (!end) return;
        const finalized = await stopSessionFlow({
          running: { ...latest, auto_end_note: end.note },
          station,
          finalStatus: end.status,
          detectedAt: end.detectedAt,
        });
        if (finalized) appLogger.info({ session_id: running.id, station_id: station.id }, '[watchdog] Sessão finalizada automaticamente.');
      } catch (error) {
        if (!isUniqueRunningByStation(error)) {
          appLogger.warn({ err: error, station_id: station.id }, '[watchdog] Falha ao processar esta??o.');
        }
      }
    }));
  } catch (error) {
    appLogger.error({ err: error }, '[watchdog] Falha ao recuperar monitoramento.');
  } finally {
    sessionWatchdogRunning = false;
  }
}

const MAX_RECONCILIATION_ATTEMPTS = 2;
const RECONCILIATION_FILTER = `s.status='done' AND s.reconciliation->>'status' IN ('pending','inconclusive')
  AND COALESCE(s.reconciliation->>'manual','false') <> 'true'
  AND COALESCE(s.reconciliation->>'history_recovered','false') <> 'true'
  AND COALESCE((s.reconciliation->>'automatic_attempts')::integer,0) < ${MAX_RECONCILIATION_ATTEMPTS}
  AND s.start_time >= NOW() - INTERVAL '7 days'`;
const RECONCILIATION_DELAY_MS = 5 * 60 * 1000;
const needsReconciliation = (validation) => !validation.manual && !validation.history_recovered
  && (validation.automatic_attempts ?? 0) < MAX_RECONCILIATION_ATTEMPTS
  && ['pending', 'inconclusive'].includes(validation.status);

async function loadMonitoring() {
  const [stations, sessions, pending] = await Promise.all([
    stationsRepo.listAll(),
    sessionsRepo.listCurrentRunning(),
    pgDb.query(`SELECT s.id, s.reconciliation->>'last_attempt_at' AS last_attempt_at
      FROM sessions s WHERE ${RECONCILIATION_FILTER}`),
  ]);
  for (const station of stations) {
    if (!monitoredStations.has(String(station.id))) cacheStation(station);
  }
  for (const session of sessions) {
    if (!endedDuringStartup.has(session.id) && !monitoredSessions.has(String(session.station_id))) cacheSession(session);
  }
  for (const session of pending) {
    if (!reconciliationQueue.has(session.id)) {
      reconciliationQueue.set(session.id, session.last_attempt_at ? Date.parse(session.last_attempt_at) + RECONCILIATION_DELAY_MS : 0);
    }
  }
  monitoringLoaded = true;
  endedDuringStartup.clear();
  appLogger.info({ active_stations: stations.filter(station => station.is_active).length }, '[watchdog] Monitoramento Tuya iniciado.');
}

let reconciliationRetryRunning = false;
function startReconciliationRetries() {
  const timer = setInterval(async () => {
    if (!monitoringLoaded || reconciliationRetryRunning) return;
    const next = [...reconciliationQueue]
      .filter(([, due]) => due <= Date.now())
      .sort(([, first], [, second]) => first - second)[0];
    if (!next) return;
    const [id] = next;
    reconciliationRetryRunning = true;
    reconciliationQueue.set(id, Date.now() + RECONCILIATION_DELAY_MS);
    try {
      const [session] = await pgDb.query(`SELECT s.*, st.tuya_device_id FROM sessions s
        JOIN stations st ON st.id=s.station_id WHERE s.id=$1 AND ${RECONCILIATION_FILTER}`, [id]);
      if (!session) {
        reconciliationQueue.delete(id);
        return;
      }
      const attempted = new Date().toISOString();
      const automaticAttempts = (session.reconciliation.automatic_attempts ?? 0) + 1;
      const endBound = new Date(session.reconciliation.end_detected_at || session.end_time).getTime();
      try {
        if (Number.isFinite(endBound)) await recoverHistoricalReadings(session, session, endBound);
        let verifiedEndTime = null;
        if (!session.end_time && Number.isFinite(endBound)) {
          const events = extractDeviceLogs(await getDeviceLogs(session.tuya_device_id, {
            code: 'work_state', startTime: new Date(session.start_time).getTime(), endTime: endBound,
          })).filter((entry) => Number.isFinite(Number(entry.event_time))
            && Number(entry.event_time) >= new Date(session.start_time).getTime() && Number(entry.event_time) <= endBound)
            .sort((a, b) => Number(b.event_time) - Number(a.event_time));
          if (['charger_end', 'charger_finish', 'charger_finished'].includes(events[0]?.value)) {
            verifiedEndTime = new Date(Number(events[0].event_time));
            session.end_time = verifiedEndTime;
          }
        }
        const validation = { ...reconcile(session, await energyReadingsRepo.list(id), config.energyValidation),
          end_detected_at: session.reconciliation.end_detected_at, end_time_source: verifiedEndTime ? 'tuya_history' : session.reconciliation.end_time_source,
          end_time_uncertain: verifiedEndTime ? false : session.reconciliation.end_time_uncertain,
          last_attempt_at: attempted, automatic_attempts: automaticAttempts };
        await reviseEnergy(id, null, { reconciliation: validation, verified_end_time: verifiedEndTime }, 'Nova tentativa após indisponibilidade ou dados insuficientes.');
        if (!needsReconciliation(validation)) reconciliationQueue.delete(id);
      } catch (error) {
        await pgDb.query(`UPDATE sessions SET reconciliation=reconciliation || $2::jsonb
          WHERE id=$1 AND reconciliation->>'status' IN ('pending','inconclusive')
            AND COALESCE(reconciliation->>'manual','false') <> 'true'
            AND COALESCE(reconciliation->>'history_recovered','false') <> 'true'`,
        [id, { last_attempt_at: attempted, automatic_attempts: automaticAttempts }]);
        if (automaticAttempts >= MAX_RECONCILIATION_ATTEMPTS) reconciliationQueue.delete(id);
        appLogger.warn({ session_id: id }, 'Conciliação pendente: histórico Tuya ainda indisponível.');
      }
    } catch (error) { appLogger.warn('Falha na nova tentativa de concilia??o.'); }
    finally { reconciliationRetryRunning = false; }
  }, 60000);
  timer.unref();
}

const externalHistory = createExternalSessionHistory({ getDeviceLogs, clock: () => Date.now(), save: async (station, periods) => {
  if (monitoredStations.get(String(station.id)) !== station) return;
  const tariffPerKwh = await getTariffPerKwh();
  const { inserted, completed } = await sessionsRepo.saveRecoveredExternalSessions(station, periods, tariffPerKwh);
  for (const session of completed) {
    forgetSession(session);
    reconciliationQueue.delete(session.id);
  }
  if (inserted.length || completed.length) {
    appLogger.info({ station_id: station.id, inserted, completed: completed.map(({ id }) => id) },
      '[watchdog] Recargas recuperadas do histórico Tuya.');
  }
} });

let externalHistoryRunning = false;
async function runExternalHistoryTick() {
  if (!monitoringLoaded || externalHistoryRunning) return;
  externalHistoryRunning = true;
  try {
    await Promise.all([...monitoredStations.values()].filter(station => station.is_active).map(async (station) => {
      try { await externalHistory.recover(station); }
      catch (error) { appLogger.warn({ err: error, station_id: station.id }, '[watchdog] Falha ao recuperar histórico externo.'); }
    }));
  } finally {
    externalHistoryRunning = false;
  }
}

function startBackgroundJobs() {
  const watchdogTimer = setInterval(runSessionWatchdogTick, SESSION_WATCHDOG_INTERVAL_MS);
  watchdogTimer.unref();
  startReconciliationRetries();
  const historyTimer = setInterval(runExternalHistoryTick, 60000);
  historyTimer.unref();
  const pushTimer = setInterval(adminPush.tick, 15000);
  pushTimer.unref();

  return Promise.all([runSessionWatchdogTick().then(runExternalHistoryTick), adminPush.tick()]);
}

async function stopSessionAsAdmin(body) {
  const stationId = parsePositiveInt(body?.station_id);
  if (!stationId) {
    return {
      ok: false,
      statusCode: 400,
      body: { success: false, message: "station_id e obrigatorio." },
    };
  }

  const station = await stationsRepo.getById(stationId);
  if (!station) {
    return {
      ok: false,
      statusCode: 404,
      body: { success: false, message: "Estacao nao encontrada." },
    };
  }

  const running = await sessionsRepo.getRunningByStation(stationId);
  if (!running) {
    await safeSwitchOff(station.tuya_device_id);
    return {
      ok: true,
      statusCode: 200,
      body: {
        success: true,
        message: "Comando de encerramento enviado. Não havia sessão ativa registrada no sistema para esta estação.",
        station_id: stationId,
        sessionId: null,
      },
    };
  }

  const finalized = await stopSessionFlow({ running, station });
  if (!finalized) {
    return {
      ok: false,
      statusCode: 409,
      body: { success: false, message: "A sessao ja foi finalizada." },
    };
  }

  return {
    ok: true,
    statusCode: 200,
    body: {
      success: true,
      message: "Sessao finalizada (admin).",
      ...finalized,
    },
  };
}

app.get("/tuya/status", requireAuth, requireAdmin, async (req, res) => {
  try {
    const stationId = parsePositiveInt(req.query.station_id);
    let deviceId = null;

    if (stationId) {
      const station = await stationsRepo.getById(stationId);
      if (!station) return res.status(404).json({ success: false, message: "Estacao nao encontrada." });
      deviceId = station.tuya_device_id;
    } else {
      deviceId = config.tuya.deviceId || null;
    }

    if (!deviceId) {
      return res.status(400).json({ success: false, message: "Envie station_id ou configure TUYA_DEVICE_ID para fallback." });
    }

    const data = await getDeviceShadow(deviceId);
    return res.json({ success: true, station_id: stationId || null, data });
  } catch (error) {
    return sendErrorResponse(res, 500, "Falha ao consultar Tuya", error);
  }
});

app.get("/api/live", requireAuth, async (req, res) => {
  try {
    const stationId = parsePositiveInt(req.query.station_id);
    if (!stationId) return res.status(400).json({ success: false, message: "station_id e obrigatorio." });

    const payload = await buildLivePayload(stationId);
    if (!payload) return res.status(404).json({ success: false, message: "Estacao nao encontrada ou inativa." });
    return res.json(payload);
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao consultar dados ao vivo", error);
  }
});

app.get("/api/admin/live", requireAuth, requireAdmin, async (req, res) => {
  try {
    const stationId = parsePositiveInt(req.query.station_id);
    if (!stationId) return res.status(400).json({ success: false, message: "station_id e obrigatorio." });

    const payload = await buildLivePayload(stationId);
    if (!payload) return res.status(404).json({ success: false, message: "Estacao nao encontrada ou inativa." });
    return res.json(payload);
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao consultar dados ao vivo", error);
  }
});

app.get("/api/session/current", requireAuth, async (req, res) => {
  try {
    const stationId = parsePositiveInt(req.query.station_id);
    if (!stationId) return res.status(400).json({ success: false, message: "station_id e obrigatorio." });

    const station = await getStationForOperation(stationId, true);
    if (!station) return res.status(404).json({ success: false, message: "Estacao nao encontrada ou inativa." });

    const running = await sessionsRepo.getRunningByStation(station.id);
    if (!running) return res.json({ success: true, active: false, occupied: false, session: null });

    const active = running.user_id === req.user.id;
    return res.json({
      success: true,
      active,
      occupied: true,
      session: {
        session_id: running.id,
        user_id: running.user_id,
        station_id: running.station_id,
        start_time: running.start_time,
      },
    });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao consultar sessao atual", error);
  }
});

app.get("/api/admin/current-sessions", requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await sessionsRepo.listCurrentRunning();
    return res.json({
      success: true,
      running: rows.map((session) => ({
        session_id: session.id,
        station_id: session.station_id,
        user_id: session.user_id,
        user_name: session.user?.name ?? null,
        user_email: session.user?.email ?? null,
        address_label: session.address?.label ?? null,
        start_time: session.start_time,
        elapsed_seconds: calcElapsedSeconds(session.start_time),
        user: session.user,
        station: session.station,
        address: session.address,
      })),
    });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao listar sessoes em andamento", error);
  }
});

function parseOffset(value) {
  return Number.isInteger(Number(value)) && Number(value) >= 0
    ? Number(value)
    : 0;
}

function mapUserSessionForUi(session) {
  const ready = billingReady(session);
  const energyKwh = ready ? session.energy_kwh : null;
  return {
    ...session,
    id: session.id,
    start_time: session.start_time,
    end_time: session.end_time,
    duration_seconds: session.duration_seconds,
    energy_kwh: energyKwh,
    energy_once: ready ? session.energy_once : null,
    price_calculated: ready ? session.price_calculated : null,
    price_override: ready ? session.price_override : null,
    billing_ready: ready,
    payment_status: session.payment_status,
    station_id: session.station_id,
    station_name: session.station_name ?? session.station?.name ?? null,
    station_location_label: session.station_location_label ?? session.station?.location_label ?? null,
    address_id: session.address_id,
    address_label: session.address_label ?? session.address?.label ?? null,
  };
}

function normalizeAdminSessionPaymentStatus(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return ADMIN_SESSION_PAYMENT_STATUSES.has(normalized) ? normalized : null;
}

function normalizeAdminSessionDateQuery(value, endOfDay = false) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed} ${endOfDay ? "23:59:59.999" : "00:00:00.000"}`;
  }
  return trimmed;
}

function normalizeNullableText(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function mapChargingClientForUi(client) {
  if (!client) return null;
  return {
    id: client.id,
    name: normalizeNullableText(client.name) || "-",
    tower: normalizeNullableText(client.tower),
    apartment: normalizeNullableText(client.apartment),
    tariff_per_kwh: client.tariff_per_kwh ?? null,
    label: [
      normalizeNullableText(client.name) || "-",
      [normalizeNullableText(client.tower), normalizeNullableText(client.apartment)]
        .filter(Boolean)
        .join("/"),
    ].filter(Boolean).join(" - "),
  };
}

function mapAdminSessionForUi(session) {
  const ready = billingReady(session);
  const display = sessionPresentation(session);
  const client = mapChargingClientForUi(session.client);
  return {
    id: session.id,
    client_id: session.client_id ?? session.client?.id ?? null,
    user_id: session.user_id ?? session.user?.id ?? null,
    station_id: session.station_id ?? session.station?.id ?? null,
    start_time: session.start_time ?? null,
    end_time: session.end_time ?? null,
    duration_seconds: session.duration_seconds ?? null,
    status: session.status ?? null,
    origin: session.origin ?? "program",
    authorization_method: session.authorization_method ?? "program",
    detected_at: session.detected_at ?? null,
    energy_kwh: display.energy_kwh,
    reconciliation: display.reconciliation,
    errors: sessionErrors(session),
    billing_ready: ready,
    provisional_energy_kwh: display.energy_kwh,
    provisional_price: display.price_override ?? display.price_calculated,
    tariff_per_kwh: session.tariff_per_kwh ?? null,
    price_calculated: display.price_calculated,
    price_override: display.price_override,
    payment_status: session.payment_status ?? null,
    notes: session.notes ?? null,
    needs_review: session.needs_review === true,
    client,
    client_name: client?.name ?? null,
    client_tower: client?.tower ?? null,
    client_apartment: client?.apartment ?? null,
    client_label: client?.label ?? null,
    user_name: normalizeNullableText(session.user_name ?? session.user?.name),
    user_email: normalizeNullableText(session.user_email ?? session.user?.email),
    station_name: normalizeNullableText(session.station_name ?? session.station?.name),
    address_label: normalizeNullableText(session.address_label ?? session.address?.label),
  };
}

async function handleMySessions(req, res, defaultLimit = 20) {
  try {
    const limit = parsePositiveInt(req.query.limit) || defaultLimit;
    const offset = parseOffset(req.query.offset);

    const sessions = await sessionsRepo.listByUser(
      req.user.id,
      limit,
      offset,
      {
        date_from: normalizeAdminSessionDateQuery(req.query.date_from),
        date_to: normalizeAdminSessionDateQuery(req.query.date_to, true),
      }
    );
    return res.json({
      success: true,
      limit,
      offset,
      sessions: sessions.map(mapUserSessionForUi),
    });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao buscar historico", error);
  }
}

app.get("/api/my/sessions", requireAuth, async (req, res) => {
  return handleMySessions(req, res, 20);
});

app.get("/api/my-sessions", requireAuth, async (req, res) => {
  return handleMySessions(req, res, 20);
});

app.get("/api/admin/sessions", requireAuth, requireAdmin, async (req, res) => {
  try {
    const limit = parsePositiveInt(req.query.limit) || 20;
    const offset = parseOffset(req.query.offset);
    const paymentStatus = req.query.payment_status == null
      ? undefined
      : normalizeAdminSessionPaymentStatus(String(req.query.payment_status));

    if (req.query.payment_status != null && paymentStatus == null) {
      return res.status(400).json({ success: false, message: "payment_status invalido." });
    }

    const sessions = await sessionsRepo.listAdmin({
      user_id: parsePositiveInt(req.query.user_id),
      only_errors: req.query.only_errors === 'true',
      station_id: parsePositiveInt(req.query.station_id),
      status: req.query.status ? String(req.query.status).trim() : undefined,
      payment_status: paymentStatus,
      date_from: normalizeAdminSessionDateQuery(req.query.date_from),
      date_to: normalizeAdminSessionDateQuery(req.query.date_to, true),
      limit,
      offset,
    });

    return res.json({
      success: true,
      limit,
      offset,
      sessions: sessions.map(mapAdminSessionForUi),
    });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao listar sessoes", error);
  }
});

app.get('/api/admin/sessions/:id/energy', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'ID inválido.' });
    const session = await sessionsRepo.getById(id);
    if (!session) return res.status(404).json({ success: false, message: 'Sessão não encontrada.' });
    const revisions = await pgDb.query('SELECT actor_id, created_at, action, before_values, after_values, reason FROM session_revisions WHERE session_id=$1 ORDER BY id DESC LIMIT 50', [id]);
    return res.json({ success: true, reconciliation: sessionPresentation(session).reconciliation, revisions });
  } catch (error) { return sendErrorResponse(res, 500, 'Erro ao consultar validação.', error); }
});

app.post('/api/admin/sessions/:id/validate', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'ID inválido.' });
    const session = await sessionsRepo.getById(id);
    if (!session) return res.status(404).json({ success: false, message: 'Sessão não encontrada.' });
    if (session.status !== 'done') return res.status(409).json({ success: false, message: 'Encerre a sessão antes de validar.' });
    let result;
    if (req.body?.action === 'reconcile') {
      result = reconcile(session, await energyReadingsRepo.list(id), config.energyValidation);
    } else {
      const rawEnergy = req.body?.energy_kwh;
      const energy = typeof rawEnergy === 'string' && !rawEnergy.trim() ? null : toFiniteNumber(rawEnergy);
      if (energy == null || energy < 0 || energy > 10000) return res.status(400).json({ success: false, message: 'Informe um consumo válido entre 0 e 10.000 kWh.' });
      result = { ...sessionPresentation(session).reconciliation, status: 'validated', reconciled_kwh: energy, manual: true, validated_by: req.user.id, validated_at: new Date().toISOString() };
    }
    const reason = normalizeNullableText(req.body?.reason) || (req.body?.action === 'reconcile' ? 'Nova comparação das leituras persistidas.' : 'Correção manual do consumo.');
    await reviseEnergy(id, req.user.id, { reconciliation: result }, reason);
    const [updated] = await sessionsRepo.listAdmin({ id, limit: 1 });
    return res.json({ success: true, session: mapAdminSessionForUi(updated) });
  } catch (error) { return sendErrorResponse(res, 409, 'Não foi possível validar a sessão.', error); }
});

app.patch("/api/admin/sessions/:id", requireAuth, requireAdmin, async (req, res) => {
  try {
    const sessionId = parsePositiveInt(req.params.id);
    if (!sessionId) return res.status(400).json({ success: false, message: "id invalido." });

    const body = req.body || {};
    const patch = {};

    if (Object.prototype.hasOwnProperty.call(body, "payment_status")) {
      const paymentStatus = normalizeAdminSessionPaymentStatus(body.payment_status);
      if (!paymentStatus) {
        return res.status(400).json({ success: false, message: "payment_status invalido." });
      }
      patch.payment_status = paymentStatus;
    }

    if (Object.prototype.hasOwnProperty.call(body, "price_override")) {
      if (body.price_override == null || body.price_override === "") {
        patch.price_override = null;
      } else {
        const priceOverride = toFiniteNumber(body.price_override);
        if (priceOverride == null || priceOverride < 0) {
          return res.status(400).json({ success: false, message: "price_override invalido." });
        }
        patch.price_override = round2(priceOverride);
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, "notes")) {
      if (body.notes == null) {
        patch.notes = null;
      } else if (typeof body.notes === "string") {
        patch.notes = body.notes.trim() || null;
      } else {
        return res.status(400).json({ success: false, message: "notes deve ser string ou null." });
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, "needs_review")) {
      if (typeof body.needs_review !== "boolean") {
        return res.status(400).json({ success: false, message: "needs_review deve ser boolean." });
      }
      patch.needs_review = body.needs_review;
    }

    if (Object.prototype.hasOwnProperty.call(body, "client_id")) {
      if (body.client_id == null || body.client_id === "") {
        patch.client_id = null;
      } else {
        const clientId = parsePositiveInt(body.client_id);
        if (!clientId) {
          return res.status(400).json({ success: false, message: "client_id invalido." });
        }
        const client = await chargingClientsRepo.getById(clientId);
        if (!client) {
          return res.status(400).json({ success: false, message: "Cliente nao encontrado." });
        }
        patch.client_id = clientId;
      }
    }

    if (Object.keys(patch).length === 0) {
      return res.status(400).json({ success: false, message: "Nenhum campo valido para atualizar." });
    }

    const updated = await reviseEnergy(sessionId, req.user.id, patch, normalizeNullableText(body.reason) || 'Atualizacao administrativa.');
    if (!updated) return res.status(404).json({ success: false, message: "Sessao nao encontrada." });

    const [sessionWithRelations] = await sessionsRepo.listAdmin({
      id: sessionId,
      limit: 1,
      offset: 0,
    });

    return res.json({
      success: true,
      session: sessionWithRelations ? mapAdminSessionForUi(sessionWithRelations) : mapAdminSessionForUi(updated),
    });
  } catch (error) {
    return sendErrorResponse(res, error.statusCode || 500, error.publicMessage || "Erro ao atualizar sessao", error);
  }
});

app.get("/sessions", requireAuth, requireAdmin, async (req, res) => {
  try {
    const sessions = await sessionsRepo.listAdmin({
      user_id: parsePositiveInt(req.query.user_id),
      station_id: parsePositiveInt(req.query.station_id),
      status: req.query.status ? String(req.query.status) : undefined,
      date_from: req.query.date_from ? String(req.query.date_from) : undefined,
      date_to: req.query.date_to ? String(req.query.date_to) : undefined,
      limit: parsePositiveInt(req.query.limit) || 100,
      offset: Number.isInteger(Number(req.query.offset)) && Number(req.query.offset) >= 0
        ? Number(req.query.offset)
        : 0,
    });
    return res.json({ success: true, sessions: sessions.map((session) => ({ ...session, ...mapAdminSessionForUi(session) })) });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao listar sessoes", error);
  }
});

app.get("/admin/running-sessions", requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await sessionsRepo.listCurrentRunning();
    return res.json({
      success: true,
      running: rows.map((session) => ({
        id: session.id,
        user_id: session.user_id,
        station_id: session.station_id,
        status: session.status,
        start_time: session.start_time,
      })),
    });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao listar sessoes running", error);
  }
});

app.post("/admin/force-close-running", requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await pgDb.query(
      `
        UPDATE sessions
        SET
          status = 'done',
          end_time = NOW(),
          notes = CASE
            WHEN notes IS NULL OR notes = '' THEN 'Encerrada manualmente pelo admin.'
            ELSE notes || ' | Encerrada manualmente pelo admin.'
          END,
          needs_review = TRUE
        WHERE status = 'running'
        RETURNING id
      `
    );
    return res.json({ success: true, closed: rows.length, session_ids: rows.map((row) => row.id) });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao forcar encerramento", error);
  }
});

app.post("/admin/set-paid", requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parsePositiveInt(req.body?.sessionId);
    if (!id) return res.status(400).json({ success: false, message: "sessionId invalido" });

    let paymentStatus = null;
    if (typeof req.body?.paid === "boolean") {
      paymentStatus = req.body.paid ? "pago" : "pendente";
    } else if (typeof req.body?.payment_status === "string" && req.body.payment_status.trim()) {
      paymentStatus = normalizeAdminSessionPaymentStatus(req.body.payment_status);
    }
    if (!paymentStatus) {
      return res.status(400).json({ success: false, message: "Informe paid (boolean) ou payment_status (string)." });
    }

    const updated = await reviseEnergy(id, req.user.id, { payment_status: paymentStatus }, 'Atualizacao de pagamento.');
    if (!updated) return res.status(404).json({ success: false, message: "Sessao nao encontrada." });
    return res.json({ success: true, session: updated });
  } catch (error) {
    return sendErrorResponse(res, error.statusCode || 500, error.publicMessage || "Erro ao atualizar pagamento", error);
  }
});

app.post("/session/start", requireAuth, async (req, res) => {
  try {
    const stationId = parsePositiveInt(req.body?.station_id);
    const addressId = parsePositiveInt(req.body?.address_id);
    if (!stationId) return res.status(400).json({ success: false, message: "station_id e obrigatorio." });
    if (!addressId) return res.status(400).json({ success: false, message: "address_id e obrigatorio." });

    const station = await getStationForOperation(stationId, true);
    if (!station) return res.status(404).json({ success: false, message: "Estacao nao encontrada ou inativa." });

    const address = await addressesRepo.getByIdForUser(addressId, req.user.id);
    if (!address) {
      return res.status(400).json({ success: false, message: "address_id nao pertence ao usuario logado." });
    }

    const userRunning = await sessionsRepo.getRunningByUser(req.user.id);
    if (userRunning) {
      return res.status(409).json({ success: false, message: "Voce ja tem sessao em andamento." });
    }

    let started;
    try {
      started = await startSessionFlow({ userId: req.user.id, addressId: address.id, station });
    } catch (error) {
      if (isUniqueRunningByStation(error)) return res.status(409).json({ success: false, message: "Estacao ocupada" });
      if (isUniqueRunningByUser(error)) return res.status(409).json({ success: false, message: "Voce ja tem sessao em andamento" });
      throw error;
    }

    if (!started.success) return res.status(started.statusCode).json(started.body);
    return res.json(started.body);
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao iniciar a sessao", error);
  }
});

app.post("/admin/session/start", requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await startSessionAsAdmin(req.body);
    return res.status(result.statusCode).json(result.body);
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao iniciar (admin)", error);
  }
});

app.post("/api/admin/start", requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await startSessionAsAdmin(req.body);
    return res.status(result.statusCode).json(result.body);
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao iniciar (admin)", error);
  }
});

app.post("/session/stop", requireAuth, async (req, res) => {
  try {
    const stationId = parsePositiveInt(req.body?.station_id);
    if (!stationId) return res.status(400).json({ success: false, message: "station_id e obrigatorio." });

    const station = await stationsRepo.getById(stationId);
    if (!station) return res.status(404).json({ success: false, message: "Estacao nao encontrada." });

    const running = await sessionsRepo.getRunningByStation(stationId);
    if (!running) return res.status(400).json({ success: false, message: "Nenhuma sessao running nesta estacao." });
    if (running.user_id !== req.user.id) {
      return res.status(403).json({ success: false, message: "A sessao running desta estacao pertence a outro usuario." });
    }

    const finalized = await stopSessionFlow({ running, station });
    if (!finalized) return res.status(409).json({ success: false, message: "A sessao ja foi finalizada." });
    return res.json({ success: true, message: "Sessao finalizada.", ...finalized });
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao finalizar sessao", error);
  }
});

app.post("/admin/session/stop", requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await stopSessionAsAdmin(req.body);
    return res.status(result.statusCode).json(result.body);
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao parar (admin)", error);
  }
});

app.post("/api/admin/stop", requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await stopSessionAsAdmin(req.body);
    return res.status(result.statusCode).json(result.body);
  } catch (error) {
    return sendErrorResponse(res, 500, "Erro ao parar (admin)", error);
  }
});

if (hasFrontendDist) {
  app.use(express.static(frontendDistDir));

  app.get(/^(?!\/(?:api|session|auth)(?:\/|$)).*/, (_, res) => {
    return res.sendFile(frontendIndexPath);
  });
}

app.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
  const publicMessage = error?.publicMessage
    || (statusCode < 500 ? error?.message : "Erro interno do servidor.");

  return sendErrorResponse(
    res,
    statusCode,
    publicMessage,
    error
  );
});

const PORT = config.port;
app.listen(PORT, "0.0.0.0", () => {
  void startBackgroundJobs();
  appLogger.info({ port: PORT }, `Servidor rodando em http://localhost:${PORT}`);
});

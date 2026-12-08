const pgDb = require("../db/pg");
const { ERROR_SESSION_FILTER } = require('../services/sessionErrors');

function toFiniteNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const normalized = value.replace(",", ".");
    const parsed = Number(normalized);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function mapSessionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    client_id: row.client_id ?? null,
    user_id: row.user_id,
    address_id: row.address_id,
    station_id: row.station_id,
    status: row.status,
    start_time: row.start_time ?? null,
    end_time: row.end_time ?? null,
    duration_seconds: row.duration_seconds == null ? null : Number(row.duration_seconds),
    start_energy_total: toFiniteNumber(row.start_energy_total),
    end_energy_total: toFiniteNumber(row.end_energy_total),
    energy_once: toFiniteNumber(row.energy_once),
    energy_kwh: toFiniteNumber(row.energy_kwh),
    energy_source: row.energy_source ?? null,
    reconciliation: row.reconciliation ?? null,
    origin: row.origin ?? "program",
    authorization_method: row.authorization_method ?? "program",
    detected_at: row.detected_at ?? null,
    needs_review: row.needs_review === true,
    notes: row.notes ?? null,
    tariff_per_kwh: toFiniteNumber(row.tariff_per_kwh),
    price_calculated: toFiniteNumber(row.price_calculated),
    price_override: toFiniteNumber(row.price_override),
    payment_status: row.payment_status ?? null,
    paid_at: row.paid_at ?? null,
  };
}

function mapSessionWithRelations(row) {
  if (!row) return null;
  return {
    ...mapSessionRow(row),
    user: row.u_id == null ? null : {
      id: row.u_id,
      name: row.u_name,
      email: row.u_email,
      cpf: row.u_cpf ?? null,
      tower: row.u_tower ?? null,
      apartment: row.u_apartment ?? null,
      is_admin: row.u_is_admin === true,
    },
    client: row.c_id == null ? null : {
      id: row.c_id,
      name: row.c_name,
      tower: row.c_tower ?? null,
      apartment: row.c_apartment ?? null,
      tariff_per_kwh: toFiniteNumber(row.c_tariff_per_kwh),
    },
    station: row.st_id == null ? null : {
      id: row.st_id,
      name: row.st_name,
      location_label: row.st_location_label ?? null,
      tuya_device_id: row.st_tuya_device_id,
      max_current_a: row.st_max_current_a,
      is_active: row.st_is_active === true,
    },
    address: row.ad_id == null ? null : {
      id: row.ad_id,
      label: row.ad_label,
      street: row.ad_street ?? null,
      number: row.ad_number ?? null,
      neighborhood: row.ad_neighborhood ?? null,
      city: row.ad_city ?? null,
      state: row.ad_state ?? null,
      zip: row.ad_zip ?? null,
      is_default: row.ad_is_default === true,
    },
  };
}

function getExecutor(tx) {
  return tx && typeof tx.query === "function" ? tx : pgDb;
}

function normalizeLimit(value, fallback = 50, max = 500) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

function normalizeOffset(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return fallback;
  return n;
}

async function getRunningByStation(stationId, tx) {
  const db = getExecutor(tx);
  const rows = await db.query(
    `
      SELECT
        id,
        client_id,
        user_id,
        address_id,
        station_id,
        status,
        start_time,
        end_time,
        duration_seconds,
        start_energy_total,
        end_energy_total,
        energy_once,
        energy_kwh,
        energy_source,
        reconciliation,
        origin,
        authorization_method,
        detected_at,
        needs_review,
        notes,
        tariff_per_kwh,
        price_calculated,
        price_override,
        payment_status,
        paid_at
      FROM sessions
      WHERE station_id = $1 AND status = 'running'
      ORDER BY start_time DESC, id DESC
      LIMIT 1
    `,
    [stationId]
  );

  return mapSessionRow(rows[0]);
}

async function getRunningByUser(userId, tx) {
  const db = getExecutor(tx);
  const rows = await db.query(
    `
      SELECT
        id,
        client_id,
        user_id,
        address_id,
        station_id,
        status,
        start_time,
        end_time,
        duration_seconds,
        start_energy_total,
        end_energy_total,
        energy_once,
        energy_kwh,
        energy_source,
        reconciliation,
        origin,
        authorization_method,
        detected_at,
        needs_review,
        notes,
        tariff_per_kwh,
        price_calculated,
        price_override,
        payment_status,
        paid_at
      FROM sessions
      WHERE user_id = $1 AND status = 'running'
      ORDER BY start_time DESC, id DESC
      LIMIT 1
    `,
    [userId]
  );

  return mapSessionRow(rows[0]);
}

async function getById(sessionId, tx) {
  const db = getExecutor(tx);
  const rows = await db.query(
    `
      SELECT
        id,
        client_id,
        user_id,
        address_id,
        station_id,
        status,
        start_time,
        end_time,
        duration_seconds,
        start_energy_total,
        end_energy_total,
        energy_once,
        energy_kwh,
        energy_source,
        reconciliation,
        origin,
        authorization_method,
        detected_at,
        needs_review,
        notes,
        tariff_per_kwh,
        price_calculated,
        price_override,
        payment_status,
        paid_at
      FROM sessions
      WHERE id = $1
      LIMIT 1
    `,
    [sessionId]
  );

  return mapSessionRow(rows[0]);
}

async function findExternalNearStart({ station_id, start_time }, tx) {
  const db = getExecutor(tx);
  const rows = await db.query(
    `
      SELECT
        id,
        client_id,
        user_id,
        address_id,
        station_id,
        status,
        start_time,
        end_time,
        duration_seconds,
        start_energy_total,
        end_energy_total,
        energy_once,
        energy_kwh,
        energy_source,
        reconciliation,
        origin,
        authorization_method,
        detected_at,
        needs_review,
        notes,
        tariff_per_kwh,
        price_calculated,
        price_override,
        payment_status,
        paid_at
      FROM sessions
      WHERE
        station_id = $1
        AND origin = 'external'
        AND status IN ('running', 'done')
        AND (start_time = $2 OR (start_time < $2 AND end_time > $2))
      ORDER BY start_time DESC, id DESC
      LIMIT 1
    `,
    [station_id, start_time]
  );

  return mapSessionRow(rows[0]);
}

async function saveRecoveredExternalSessions(station, periods, tariffPerKwh) {
  return pgDb.withTransaction(async (tx) => {
    const [active] = await tx.query(`SELECT id FROM stations
      WHERE id=$1 AND tuya_device_id=$2 AND is_active FOR NO KEY UPDATE`, [station.id, station.tuya_device_id]);
    if (!active) return { inserted: [], completed: [] };

    const inserted = [];
    const completed = [];
    for (const period of periods) {
      const validation = {
        status: 'inconclusive', history_recovered: true, end_time_source: 'tuya_history',
        end_time_uncertain: false, counter_kwh: period.energyKwh, once_kwh: period.onceKwh,
        proposed_kwh: period.energyKwh, reconciled_kwh: null, issues: ['incomplete_coverage'],
      };
      const [running] = await tx.query(`SELECT id, tariff_per_kwh,
          FLOOR(EXTRACT(EPOCH FROM ($3::timestamptz - start_time)))::integer AS seconds FROM sessions
        WHERE station_id=$1 AND status='running' AND start_time < $3
          AND start_time BETWEEN $2::timestamptz - INTERVAL '2 minutes' AND $2::timestamptz + INTERVAL '2 minutes'
          AND start_energy_total = $4::numeric FOR UPDATE`,
      [station.id, period.startTime, period.endTime, period.startKwh]);
      if (running) {
        const tariff = running.tariff_per_kwh ?? tariffPerKwh;
        const session = await finishSession(running.id, {
          status: 'done', end_time: period.endTime, duration_seconds: running.seconds,
          end_energy_total: period.endKwh, energy_kwh: period.energyKwh, energy_once: period.onceKwh,
          energy_source: 'total_delta', tariff_per_kwh: tariff, needs_review: true, reconciliation: validation,
          price_calculated: Math.round(period.energyKwh * Number(tariff) * 100) / 100,
        }, tx);
        if (session) {
          await tx.query(`INSERT INTO session_revisions (session_id, action, before_values, after_values, reason)
            VALUES ($1,'physical_end','{}'::jsonb,$2,'Encerramento recuperado do histórico Tuya.')`, [running.id, validation]);
          completed.push(session);
        }
        continue;
      }
      const [row] = await tx.query(`INSERT INTO sessions
        (station_id, status, start_time, end_time, duration_seconds, start_energy_total, end_energy_total,
         energy_kwh, energy_once, energy_source, tariff_per_kwh, price_calculated, origin,
         authorization_method, detected_at, notes, needs_review, reconciliation)
        SELECT $1, 'done', $2, $3, FLOOR(EXTRACT(EPOCH FROM ($3::timestamptz - $2::timestamptz)))::integer,
          $4, $5, $6, $7, 'total_delta', $8, ROUND($6::numeric * $8::numeric, 2), 'external', 'unknown',
          NOW(), 'Recarga externa recuperada do histórico Tuya.', TRUE, $9
        WHERE NOT EXISTS (
          SELECT 1 FROM sessions s WHERE s.station_id=$1 AND s.status IN ('running','done')
            AND (s.start_time=$2 OR (s.start_time < $3 AND (s.end_time > $2 OR s.status='running'))
              OR (s.end_time IS NULL AND s.start_time BETWEEN $2::timestamptz - INTERVAL '2 minutes' AND $2::timestamptz + INTERVAL '2 minutes'
                AND ABS(s.start_energy_total - $4::numeric) <= 0.05))
        ) RETURNING id`, [station.id, period.startTime, period.endTime, period.startKwh, period.endKwh,
        period.energyKwh, period.onceKwh, tariffPerKwh, validation]);
      if (row) inserted.push(row.id);
    }
    return { inserted, completed };
  });
}

async function recoverRecentlyEndedProgramSession({ station_id, start_time, start_energy_total }, tx) {
  const db = getExecutor(tx);
  const rows = await db.query(
    `
      WITH candidate AS (
        SELECT id
        FROM sessions
        WHERE
          station_id = $1
          AND origin = 'program'
          AND user_id IS NOT NULL
          AND status = 'done'
          AND notes LIKE '%auto-ended:%'
          AND reconciliation->>'status' IS DISTINCT FROM 'validated'
          AND end_time >= NOW() - INTERVAL '30 minutes'
          AND COALESCE(energy_kwh, 0) <= 0.2
          AND ($3::numeric IS NULL OR start_energy_total IS NULL OR ABS(start_energy_total - $3::numeric) <= 0.05)
          AND (
            $2::timestamptz IS NOT NULL
            AND start_time BETWEEN ($2::timestamptz - INTERVAL '2 minutes') AND ($2::timestamptz + INTERVAL '2 minutes')
          )
          AND NOT EXISTS (SELECT 1 FROM sessions other WHERE other.station_id = $1 AND other.status = 'running')
        ORDER BY end_time DESC, id DESC
        LIMIT 1
      )
      UPDATE sessions s
      SET
        status = 'running',
        end_time = NULL,
        duration_seconds = NULL,
        end_energy_total = NULL,
        energy_once = NULL,
        energy_kwh = NULL,
        energy_source = NULL,
        reconciliation = NULL,
        needs_review = FALSE,
        price_calculated = NULL,
        start_energy_total = COALESCE(s.start_energy_total, $3::numeric),
        notes = CONCAT_WS(
          E'\\n',
          NULLIF(s.notes, ''),
          'Sessao reaberta automaticamente: o carregador continuou carregando apos encerramento prematuro.'
        )
      FROM candidate
      WHERE s.id = candidate.id
      RETURNING
        s.id,
        s.client_id,
        s.user_id,
        s.address_id,
        s.station_id,
        s.status,
        s.start_time,
        s.end_time,
        s.duration_seconds,
        s.start_energy_total,
        s.end_energy_total,
        s.energy_once,
        s.energy_kwh,
        s.energy_source,
        s.reconciliation,
        s.origin,
        s.authorization_method,
        s.detected_at,
        s.needs_review,
        s.notes,
        s.tariff_per_kwh,
        s.price_calculated,
        s.price_override,
        s.payment_status,
        s.paid_at
    `,
    [
      station_id,
      start_time ?? null,
      start_energy_total == null ? null : start_energy_total,
    ]
  );

  return mapSessionRow(rows[0]);
}

async function createRunning(payload, tx) {
  const db = getExecutor(tx);
  const {
    user_id,
    address_id,
    station_id,
    start_energy_total,
    tariff_per_kwh,
    notes,
    start_time,
    origin,
    authorization_method,
    detected_at,
  } = payload;

  const rows = await db.query(
    `
      INSERT INTO sessions (
        user_id,
        address_id,
        station_id,
        status,
        start_time,
        start_energy_total,
        tariff_per_kwh,
        notes,
        origin,
        authorization_method,
        detected_at
      )
      VALUES ($1, $2, $3, 'running', COALESCE($4, NOW()), $5, $6, $7, $8, $9, $10)
      RETURNING
        id,
        client_id,
        user_id,
        address_id,
        station_id,
        status,
        start_time,
        end_time,
        duration_seconds,
        start_energy_total,
        end_energy_total,
        energy_once,
        energy_kwh,
        energy_source,
        reconciliation,
        origin,
        authorization_method,
        detected_at,
        needs_review,
        notes,
        tariff_per_kwh,
        price_calculated,
        price_override,
        payment_status,
        paid_at
    `,
    [
      user_id,
      address_id,
      station_id,
      start_time ?? null,
      start_energy_total == null ? null : start_energy_total,
      tariff_per_kwh == null ? null : tariff_per_kwh,
      notes ?? null,
      origin ?? "program",
      authorization_method ?? "program",
      detected_at ?? null,
    ]
  );

  return mapSessionRow(rows[0]);
}

async function finishSession(sessionId, patch, tx) {
  const db = getExecutor(tx);
  const updates = [];
  const values = [];
  let idx = 1;

  const allowedFields = [
    "status",
    "end_time",
    "duration_seconds",
    "end_energy_total",
    "energy_once",
    "energy_kwh",
    "energy_source",
    "reconciliation",
    "needs_review",
    "notes",
    "tariff_per_kwh",
    "price_calculated",
    "price_override",
    "payment_status",
    "paid_at",
  ];

  for (const field of allowedFields) {
    if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;
    updates.push(`${field} = $${idx}`);
    values.push(patch[field]);
    idx += 1;
  }

  if (updates.length === 0) {
    return getById(sessionId, tx);
  }

  const whereIdx = idx;
  const rows = await db.query(
    `
      UPDATE sessions
      SET ${updates.join(", ")}
      WHERE id = $${whereIdx} AND status = 'running'
      RETURNING
        id,
        client_id,
        user_id,
        address_id,
        station_id,
        status,
        start_time,
        end_time,
        duration_seconds,
        start_energy_total,
        end_energy_total,
        energy_once,
        energy_kwh,
        energy_source,
        reconciliation,
        origin,
        authorization_method,
        detected_at,
        needs_review,
        notes,
        tariff_per_kwh,
        price_calculated,
        price_override,
        payment_status,
        paid_at
    `,
    [...values, sessionId]
  );

  return mapSessionRow(rows[0]);
}

async function listByUser(userId, limit = 50, offset = 0, filters = {}) {
  const clauses = ["s.user_id = $1"];
  const values = [userId];
  let idx = 2;

  if (filters.date_from) {
    clauses.push(`s.start_time >= $${idx}`);
    values.push(filters.date_from);
    idx += 1;
  }

  if (filters.date_to) {
    clauses.push(`s.start_time <= $${idx}`);
    values.push(filters.date_to);
    idx += 1;
  }

  const limitParam = idx;
  const offsetParam = idx + 1;

  const rows = await pgDb.query(
    `
      SELECT
        s.id,
        s.client_id,
        s.user_id,
        s.address_id,
        s.station_id,
        s.status,
        s.start_time,
        s.end_time,
        s.duration_seconds,
        s.start_energy_total,
        s.end_energy_total,
        s.energy_once,
        s.energy_kwh,
        s.energy_source,
        s.reconciliation,
        s.origin,
        s.authorization_method,
        s.detected_at,
        s.needs_review,
        s.notes,
        s.tariff_per_kwh,
        s.price_calculated,
        s.price_override,
        s.payment_status,
        s.paid_at,
        st.name AS station_name,
        st.location_label AS station_location_label,
        ad.label AS address_label
      FROM sessions s
      LEFT JOIN stations st ON st.id = s.station_id
      LEFT JOIN addresses ad ON ad.id = s.address_id
      WHERE ${clauses.join(" AND ")}
      ORDER BY s.start_time DESC, s.id DESC
      LIMIT $${limitParam} OFFSET $${offsetParam}
    `,
    [...values, normalizeLimit(limit, 50, 200), normalizeOffset(offset, 0)]
  );

  return rows.map((row) => ({
    ...mapSessionRow(row),
    station_name: row.station_name ?? null,
    station_location_label: row.station_location_label ?? null,
    address_label: row.address_label ?? null,
    station: {
      name: row.station_name ?? null,
      location_label: row.station_location_label ?? null,
    },
    address: {
      label: row.address_label ?? null,
    },
  }));
}

async function listAdmin(filters = {}) {
  const clauses = [];
  if (filters.only_errors === true) clauses.push(ERROR_SESSION_FILTER);
  const values = [];
  let idx = 1;

  if (filters.id != null) {
    clauses.push(`s.id = $${idx}`);
    values.push(filters.id);
    idx += 1;
  }
  if (filters.user_id != null) {
    clauses.push(`s.user_id = $${idx}`);
    values.push(filters.user_id);
    idx += 1;
  }
  if (filters.station_id != null) {
    clauses.push(`s.station_id = $${idx}`);
    values.push(filters.station_id);
    idx += 1;
  }
  if (filters.status) {
    clauses.push(`s.status = $${idx}`);
    values.push(String(filters.status));
    idx += 1;
  }
  if (filters.payment_status) {
    clauses.push(`s.payment_status = $${idx}`);
    values.push(String(filters.payment_status));
    idx += 1;
  }
  if (filters.date_from) {
    clauses.push(`s.start_time >= $${idx}`);
    values.push(filters.date_from);
    idx += 1;
  }
  if (filters.date_to) {
    clauses.push(`s.start_time <= $${idx}`);
    values.push(filters.date_to);
    idx += 1;
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  const limit = normalizeLimit(filters.limit, 100, 500);
  const offset = normalizeOffset(filters.offset, 0);
  const limitParam = idx;
  const offsetParam = idx + 1;

  const rows = await pgDb.query(
    `
      SELECT
        s.id,
        s.client_id,
        s.user_id,
        s.address_id,
        s.station_id,
        s.status,
        s.start_time,
        s.end_time,
        s.duration_seconds,
        s.start_energy_total,
        s.end_energy_total,
        s.energy_once,
        s.energy_kwh,
        s.energy_source,
        s.reconciliation,
        s.origin,
        s.authorization_method,
        s.detected_at,
        s.needs_review,
        s.notes,
        s.tariff_per_kwh,
        s.price_calculated,
        s.price_override,
        s.payment_status,
        s.paid_at,
        c.id AS c_id,
        c.name AS c_name,
        c.tower AS c_tower,
        c.apartment AS c_apartment,
        c.tariff_per_kwh AS c_tariff_per_kwh,
        u.id AS u_id,
        u.name AS u_name,
        u.email AS u_email,
        u.cpf AS u_cpf,
        u.tower AS u_tower,
        u.apartment AS u_apartment,
        u.is_admin AS u_is_admin,
        st.id AS st_id,
        st.name AS st_name,
        st.location_label AS st_location_label,
        st.tuya_device_id AS st_tuya_device_id,
        st.max_current_a AS st_max_current_a,
        st.is_active AS st_is_active,
        ad.id AS ad_id,
        ad.label AS ad_label,
        ad.street AS ad_street,
        ad.number AS ad_number,
        ad.neighborhood AS ad_neighborhood,
        ad.city AS ad_city,
        ad.state AS ad_state,
        ad.zip AS ad_zip,
        ad.is_default AS ad_is_default
      FROM sessions s
      LEFT JOIN charging_clients c ON c.id = s.client_id
      LEFT JOIN users u ON u.id = s.user_id
      LEFT JOIN stations st ON st.id = s.station_id
      LEFT JOIN addresses ad ON ad.id = s.address_id
      ${where}
      ORDER BY s.start_time DESC, s.id DESC
      LIMIT $${limitParam} OFFSET $${offsetParam}
    `,
    [...values, limit, offset]
  );

  return rows.map(mapSessionWithRelations);
}

async function listCurrentRunning() {
  return listAdmin({ status: "running", limit: 1000, offset: 0 });
}

async function updateAdminFields(sessionId, patch, tx) {
  const db = getExecutor(tx);
  const updates = [];
  const values = [];
  let idx = 1;

  const setField = (field, value) => {
    updates.push(`${field} = $${idx}`);
    values.push(value);
    idx += 1;
  };

  if (Object.prototype.hasOwnProperty.call(patch, "payment_status")) {
    const paymentStatus = patch.payment_status == null ? null : String(patch.payment_status);
    setField("payment_status", paymentStatus);
    if (paymentStatus === "pago") {
      updates.push("paid_at = NOW()");
    } else if (paymentStatus) {
      setField("paid_at", null);
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, "price_override")) {
    setField("price_override", patch.price_override == null ? null : patch.price_override);
  }

  if (Object.prototype.hasOwnProperty.call(patch, "notes")) {
    setField("notes", patch.notes == null ? null : String(patch.notes));
  }

  if (Object.prototype.hasOwnProperty.call(patch, "needs_review")) {
    setField("needs_review", patch.needs_review === true);
  }

  if (Object.prototype.hasOwnProperty.call(patch, "client_id")) {
    setField("client_id", patch.client_id == null ? null : patch.client_id);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "user_id")) {
    setField("user_id", patch.user_id == null ? null : patch.user_id);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "reconciliation")) {
    setField("reconciliation", patch.reconciliation);
  }

  if (updates.length === 0) {
    return getById(sessionId, tx);
  }

  const whereIdx = idx;
  const rows = await db.query(
    `
      UPDATE sessions
      SET ${updates.join(", ")}
      WHERE id = $${whereIdx}
      RETURNING
        id,
        client_id,
        user_id,
        address_id,
        station_id,
        status,
        start_time,
        end_time,
        duration_seconds,
        start_energy_total,
        end_energy_total,
        energy_once,
        energy_kwh,
        energy_source,
        reconciliation,
        origin,
        authorization_method,
        detected_at,
        needs_review,
        notes,
        tariff_per_kwh,
        price_calculated,
        price_override,
        payment_status,
        paid_at
    `,
    [...values, sessionId]
  );

  return mapSessionRow(rows[0]);
}

module.exports = {
  getRunningByStation,
  getRunningByUser,
  getById,
  findExternalNearStart,
  saveRecoveredExternalSessions,
  recoverRecentlyEndedProgramSession,
  createRunning,
  finishSession,
  listByUser,
  listAdmin,
  listCurrentRunning,
  updateAdminFields,
};

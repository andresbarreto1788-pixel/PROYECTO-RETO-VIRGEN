import ExcelJS from "exceljs";
import { Router } from "express";
import { z } from "zod";
import { pool } from "../db/pool.js";
import { requireAdmin, safeCompare, signAdminToken } from "../middleware/auth.js";
import { loginLimiter } from "../middleware/rateLimit.js";
import { validateBody } from "../middleware/validate.js";
import { serializeAthlete } from "../lib/serialize.js";
import { generateCertificatePdf } from "../services/certificateService.js";
import { dispatchCertificateEmail } from "../services/certificateDispatch.js";
import { mergeDuplicateAthletes } from "../services/mergeDuplicatesService.js";
import { approveFullPaymentAndAssignBib, recomputeAthletePaymentStatus } from "../services/paymentService.js";

export const adminRouter = Router();

const JERSEY_CUTS = ["caballero", "dama"] as const;
const JERSEY_SIZES = ["XS", "S", "M", "L", "XL", "XXL"] as const;
const JERSEY_SIZES_BY_CUT: Record<string, readonly string[]> = {
  caballero: ["S", "M", "L", "XL", "XXL"],
  dama: ["XS", "S", "M", "L", "XL"],
};
const ROUTES = ["33K_REDOMA", "22K_ILUSTRES"] as const;
const BLOOD_TYPES = ["O+", "O-", "A+", "A-", "B+", "B-", "AB+", "AB-"] as const;

const idNumberSchema = z
  .string()
  .trim()
  .min(5, "Cédula o pasaporte inválido.")
  .max(20, "Cédula o pasaporte inválido.")
  .regex(/^[A-Za-z0-9-]+$/, "Cédula o pasaporte inválido.");

const phoneSchema = z
  .string()
  .trim()
  .min(7, "Teléfono inválido.")
  .max(20, "Teléfono inválido.")
  .regex(/^[0-9+()\- ]+$/, "Teléfono inválido.");

// --- Auth -------------------------------------------------------------

const loginSchema = z.object({
  password: z.string().min(1).max(200),
});

adminRouter.post("/login", loginLimiter, validateBody(loginSchema), (req, res) => {
  const { password } = req.body as z.infer<typeof loginSchema>;
  const adminPassword = process.env.ADMIN_PASSWORD ?? "";

  if (!adminPassword || !safeCompare(password, adminPassword)) {
    res.status(401).json({ error: "Contraseña incorrecta." });
    return;
  }

  res.json({ token: signAdminToken() });
});

// --- Métricas HUD -------------------------------------------------------

adminRouter.get("/metrics", requireAdmin, async (_req, res) => {
  const totalsRes = await pool.query(`
    SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE route = '33K_REDOMA')::int AS total_33k,
      COUNT(*) FILTER (WHERE route = '22K_ILUSTRES')::int AS total_22k,
      COUNT(*) FILTER (WHERE checked_in)::int AS checked_in
    FROM athletes
  `);

  const revenueRes = await pool.query(`
    SELECT COALESCE(SUM(amount_usd_equiv), 0) AS usd, COALESCE(SUM(amount_bs), 0) AS bs
    FROM payments WHERE status = 'APPROVED'
  `);

  res.json({
    totalAthletes: totalsRes.rows[0].total,
    total33k: totalsRes.rows[0].total_33k,
    total22k: totalsRes.rows[0].total_22k,
    checkedIn: totalsRes.rows[0].checked_in,
    totalRevenueUsd: Number(revenueRes.rows[0].usd),
    totalRevenueBs: Number(revenueRes.rows[0].bs),
  });
});

// --- Listado de atletas -------------------------------------------------

export const ATHLETE_WITH_PAYMENTS_SELECT = `
  SELECT a.*,
      t.name AS team_name,
      COALESCE(paid.paid_usd, 0) AS paid_amount_usd,
      COALESCE(pays.payments, '[]') AS payments
   FROM athletes a
   LEFT JOIN teams t ON t.id = a.team_id
   LEFT JOIN (
     SELECT athlete_id, SUM(amount_usd_equiv) AS paid_usd
     FROM payments WHERE status = 'APPROVED' GROUP BY athlete_id
   ) paid ON paid.athlete_id = a.id
   LEFT JOIN (
     SELECT athlete_id, json_agg(p.* ORDER BY p.created_at DESC) AS payments
     FROM payments p GROUP BY athlete_id
   ) pays ON pays.athlete_id = a.id
`;

adminRouter.get("/athletes", requireAdmin, async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 20));
  const offset = (page - 1) * pageSize;

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (req.query.route) {
    params.push(req.query.route);
    conditions.push(`a.route = $${params.length}`);
  }
  if (req.query.teamId) {
    params.push(req.query.teamId);
    conditions.push(`a.team_id = $${params.length}`);
  }
  if (req.query.paymentStatus) {
    params.push(req.query.paymentStatus);
    conditions.push(`a.payment_status = $${params.length}`);
  }
  if (req.query.checkedIn !== undefined) {
    params.push(req.query.checkedIn === "true");
    conditions.push(`a.checked_in = $${params.length}`);
  }
  if (typeof req.query.q === "string" && req.query.q.trim()) {
    params.push(`%${req.query.q.trim()}%`);
    const i = params.length;
    conditions.push(`(a.full_name ILIKE $${i} OR a.ci ILIKE $${i} OR a.phone ILIKE $${i} OR a.email ILIKE $${i})`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const totalRes = await pool.query(`SELECT COUNT(*)::int AS count FROM athletes a ${whereClause}`, params);

  const listParams = [...params, pageSize, offset];
  const itemsRes = await pool.query(
    `${ATHLETE_WITH_PAYMENTS_SELECT}
     ${whereClause}
     ORDER BY a.created_at DESC
     LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
    listParams,
  );

  res.json({
    items: itemsRes.rows.map(serializeAthlete),
    total: totalRes.rows[0].count,
    page,
    pageSize,
  });
});

// Ficha completa de un atleta (incluye historial de pagos con proofUrl) — usada por el
// Centro de Mando del CRM al vincular o seleccionar una conversación.
adminRouter.get("/athletes/:id", requireAdmin, async (req, res) => {
  const id = String(req.params.id);
  const { rows } = await pool.query(`${ATHLETE_WITH_PAYMENTS_SELECT} WHERE a.id = $1`, [id]);
  if (rows.length === 0) {
    res.status(404).json({ error: "Atleta no encontrado." });
    return;
  }
  res.json({ athlete: serializeAthlete(rows[0]) });
});

// --- Editar / eliminar atleta ---------------------------------------------

const EDITABLE_FIELDS = [
  "fullName",
  "ci",
  "phone",
  "state",
  "emergencyContact",
  "bloodType",
  "route",
  "jerseyCut",
  "jerseySize",
] as const;
const FIELD_TO_COLUMN: Record<(typeof EDITABLE_FIELDS)[number], string> = {
  fullName: "full_name",
  ci: "ci",
  phone: "phone",
  state: "state",
  emergencyContact: "emergency_contact",
  bloodType: "blood_type",
  route: "route",
  jerseyCut: "jersey_cut",
  jerseySize: "jersey_size",
};

const editAthleteSchema = z
  .object({
    fullName: z.string().trim().min(3, "Nombre inválido.").max(150),
    ci: idNumberSchema,
    phone: phoneSchema,
    state: z.string().trim().min(2, "Estado inválido.").max(60),
    emergencyContact: z.string().trim().min(3, "Contacto de emergencia inválido.").max(100),
    bloodType: z.enum(BLOOD_TYPES, { message: "Tipo de sangre inválido." }),
    route: z.enum(ROUTES, { message: "Ruta inválida." }),
    jerseyCut: z.enum(JERSEY_CUTS, { message: "Corte de jersey inválido." }),
    jerseySize: z.enum(JERSEY_SIZES, { message: "Talla inválida." }),
  })
  .partial()
  .refine((data) => Object.keys(data).length > 0, { message: "No hay campos para actualizar." })
  .refine(
    (data) =>
      !data.jerseySize || !data.jerseyCut || (JERSEY_SIZES_BY_CUT[data.jerseyCut]?.includes(data.jerseySize) ?? true),
    { message: "La talla no corresponde al corte seleccionado.", path: ["jerseySize"] },
  );

adminRouter.patch("/athletes/:id", requireAdmin, validateBody(editAthleteSchema), async (req, res) => {
  const id = String(req.params.id);
  const body = req.body as z.infer<typeof editAthleteSchema>;

  const updates = EDITABLE_FIELDS.filter((field) => body[field] !== undefined);

  const setClauses = updates.map((field, i) => `${FIELD_TO_COLUMN[field]} = $${i + 1}`);
  const values = updates.map((field) => body[field]);

  try {
    const result = await pool.query(
      `UPDATE athletes SET ${setClauses.join(", ")} WHERE id = $${values.length + 1} RETURNING *`,
      [...values, id],
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: "Atleta no encontrado." });
      return;
    }
    res.json({ athlete: serializeAthlete(result.rows[0]) });
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "23505") {
      res.status(409).json({ error: "Ya existe otro atleta con esa cédula." });
      return;
    }
    console.error("Error editando atleta:", err);
    res.status(500).json({ error: "No se pudo actualizar el atleta." });
  }
});

adminRouter.delete("/athletes/:id", requireAdmin, async (req, res) => {
  const id = String(req.params.id);
  const result = await pool.query("DELETE FROM athletes WHERE id = $1 RETURNING id, team_id", [id]);
  if (result.rows.length === 0) {
    res.status(404).json({ error: "Atleta no encontrado." });
    return;
  }

  // Si el atleta borrado pertenecía a un equipo, el conteo guardado en teams.member_count
  // queda desactualizado; se resincroniza aquí igual que en cada mutación del roster desde
  // el panel de equipos (ver adminTeams.ts).
  const teamId = result.rows[0].team_id;
  if (teamId) {
    await pool.query(
      "UPDATE teams SET member_count = (SELECT COUNT(*) FROM athletes WHERE team_id = $1), updated_at = NOW() WHERE id = $1",
      [teamId],
    );
  }

  res.status(204).send();
});

// --- Aprobar / rechazar / registrar abono --------------------------------

const paymentActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve"), paymentId: z.string().uuid("paymentId inválido.") }),
  z.object({ action: z.literal("reject"), paymentId: z.string().uuid("paymentId inválido.") }),
  z.object({
    action: z.literal("add_payment"),
    amountBs: z.coerce.number().positive("amountBs inválido.").max(100_000_000),
    bcvRate: z.coerce.number().positive("bcvRate inválido.").max(1_000_000),
    reference: z.string().trim().min(1, "Falta la referencia.").max(50),
    bankOrigin: z.string().trim().max(50).optional(),
  }),
]);

adminRouter.patch("/athletes/:id/payment", requireAdmin, validateBody(paymentActionSchema), async (req, res) => {
  const id = String(req.params.id);
  const body = req.body as z.infer<typeof paymentActionSchema>;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const beforeRes = await client.query("SELECT payment_status FROM athletes WHERE id = $1", [id]);
    if (beforeRes.rows.length === 0) {
      await client.query("ROLLBACK");
      res.status(404).json({ error: "Atleta no encontrado." });
      return;
    }
    const previousPaymentStatus = beforeRes.rows[0].payment_status;

    if (body.action === "approve" || body.action === "reject") {
      const newStatus = body.action === "approve" ? "APPROVED" : "REJECTED";
      const updateRes = await client.query(
        "UPDATE payments SET status = $1 WHERE id = $2 AND athlete_id = $3 RETURNING id",
        [newStatus, body.paymentId, id],
      );
      if (updateRes.rows.length === 0) {
        await client.query("ROLLBACK");
        res.status(404).json({ error: "Pago no encontrado." });
        return;
      }
    } else {
      const amountUsdEquiv = body.amountBs / body.bcvRate;
      await client.query(
        `INSERT INTO payments (athlete_id, amount_bs, amount_usd_equiv, bcv_rate, reference, bank_origin, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'APPROVED')`,
        [id, body.amountBs, amountUsdEquiv, body.bcvRate, body.reference, body.bankOrigin ?? null],
      );
    }

    const status = await recomputeAthletePaymentStatus(client, id);
    if (!status) {
      await client.query("ROLLBACK");
      res.status(404).json({ error: "Atleta no encontrado." });
      return;
    }

    // Al quedar PAID por el panel también se asigna el dorsal (si no tiene), para que el
    // certificado que se despacha abajo ya lo lleve en vez de "Se asigna en el check-in".
    if (status === "PAID") {
      await client.query(
        "UPDATE athletes SET bib_number = nextval('bib_number_seq') WHERE id = $1 AND bib_number IS NULL",
        [id],
      );
    }

    const athleteRes = await client.query("SELECT * FROM athletes WHERE id = $1", [id]);
    await client.query("COMMIT");
    const athlete = athleteRes.rows[0];
    res.json({ athlete: serializeAthlete(athlete) });

    if (previousPaymentStatus !== "PAID" && status === "PAID" && athlete.email) {
      dispatchCertificateEmail({
        athleteId: athlete.id,
        fullName: athlete.full_name,
        ci: athlete.ci,
        route: athlete.route,
        jerseyCut: athlete.jersey_cut,
        jerseySize: athlete.jersey_size,
        bibNumber: athlete.bib_number,
        qrToken: athlete.qr_token,
        email: athlete.email,
      }).catch((err) => console.error("Error despachando certificado por correo:", err));
    }
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Error actualizando pago:", err);
    res.status(500).json({ error: "No se pudo actualizar el pago." });
  } finally {
    client.release();
  }
});

// --- Aprobar solvencia desde el listado de atletas --------------------------

// Este acceso reproduce la aprobación total del CRM desde la vista principal
// de atletas: registra únicamente el saldo faltante, asigna dorsal y despacha
// el certificado/QR por correo cuando el atleta tiene email.
adminRouter.post("/athletes/:id/approve-full-payment", requireAdmin, async (req, res) => {
  const result = await approveFullPaymentAndAssignBib(String(req.params.id));
  if (!result) {
    res.status(404).json({ error: "Atleta no encontrado." });
    return;
  }

  res.json({
    athlete: serializeAthlete(result.athlete),
    becamePaid: result.becamePaid,
    bibAssigned: result.bibAssigned,
    certificateQueued: result.certificateQueued,
  });
});

// --- Fusionar inscripciones duplicadas -------------------------------------

// Une a quien se inscribió dos veces con la cédula escrita distinto ("V-123" / "123").
// Por seguridad es dryRun salvo que se envíe { "dryRun": false } de forma explícita.
adminRouter.post("/athletes/merge-duplicates", requireAdmin, async (req, res) => {
  const dryRun = req.body?.dryRun !== false;
  try {
    res.json(await mergeDuplicateAthletes(dryRun));
  } catch (err) {
    console.error("Error fusionando duplicados:", err);
    res.status(500).json({ error: "No se pudieron fusionar los duplicados." });
  }
});

// --- Asignar dorsales pendientes ------------------------------------------

// Backfill idempotente: a cada atleta PAID sin dorsal le asigna el siguiente de la
// secuencia (por orden de inscripción) y le envía su certificado actualizado. Con
// dryRun=true solo lista a quién le tocaría, sin escribir ni enviar nada.
adminRouter.post("/athletes/assign-missing-bibs", requireAdmin, async (req, res) => {
  const dryRun = req.body?.dryRun === true;
  const client = await pool.connect();
  const assigned: { row: Record<string, any>; bibNumber: number | null }[] = [];
  try {
    await client.query("BEGIN");
    const pending = await client.query(
      `SELECT * FROM athletes WHERE payment_status = 'PAID' AND bib_number IS NULL
       ORDER BY created_at, id FOR UPDATE`,
    );
    for (const row of pending.rows) {
      let bibNumber: number | null = null;
      if (!dryRun) {
        const bibRes = await client.query("SELECT nextval('bib_number_seq') AS bib");
        bibNumber = bibRes.rows[0].bib;
        await client.query("UPDATE athletes SET bib_number = $1 WHERE id = $2", [bibNumber, row.id]);
      }
      assigned.push({ row, bibNumber });
    }
    await client.query(dryRun ? "ROLLBACK" : "COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Error asignando dorsales pendientes:", err);
    res.status(500).json({ error: "No se pudieron asignar los dorsales." });
    return;
  } finally {
    client.release();
  }

  const results: { fullName: string; email: string | null; bibNumber: number | null; emailSent: boolean }[] = [];
  for (const { row: a, bibNumber } of assigned) {
    let emailSent = false;
    if (!dryRun && a.email) {
      emailSent = await dispatchCertificateEmail({
        athleteId: a.id,
        fullName: a.full_name,
        ci: a.ci,
        route: a.route,
        jerseyCut: a.jersey_cut,
        jerseySize: a.jersey_size,
        bibNumber,
        qrToken: a.qr_token,
        email: a.email,
      }).catch((err) => {
        console.error("Error enviando certificado con dorsal:", err);
        return false;
      });
    }
    results.push({ fullName: a.full_name, email: a.email, bibNumber, emailSent });
  }

  res.json({ dryRun, count: results.length, results });
});

// --- Check-in ------------------------------------------------------------

// Lookup de solo lectura para que el escáner del paddock muestre talla/estatus
// ANTES de que el organizador confirme el check-in (que sí asigna dorsal).
adminRouter.get("/check-in/preview/:qrToken", requireAdmin, async (req, res) => {
  const { qrToken } = req.params;

  const athleteRes = await pool.query(
    "SELECT * FROM athletes WHERE qr_token = $1 OR id = (SELECT athlete_id FROM athlete_qr_aliases WHERE qr_token = $1)",
    [qrToken],
  );
  if (athleteRes.rows.length === 0) {
    res.status(404).json({ error: "QR no reconocido." });
    return;
  }
  const athlete = athleteRes.rows[0];

  const sumRes = await pool.query(
    "SELECT COALESCE(SUM(amount_usd_equiv), 0) AS paid FROM payments WHERE athlete_id = $1 AND status = 'APPROVED'",
    [athlete.id],
  );
  const owedUsd = Math.max(Number(athlete.total_amount_usd) - Number(sumRes.rows[0].paid), 0);

  res.json({
    fullName: athlete.full_name,
    route: athlete.route,
    jerseyCut: athlete.jersey_cut,
    jerseySize: athlete.jersey_size,
    paymentStatus: athlete.payment_status,
    checkedIn: athlete.checked_in,
    bibNumber: athlete.bib_number,
    owedUsd,
  });
});

const checkInSchema = z.object({ qrToken: z.string().uuid("qrToken inválido.") });

adminRouter.post("/check-in", requireAdmin, validateBody(checkInSchema), async (req, res) => {
  const { qrToken } = req.body as z.infer<typeof checkInSchema>;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const athleteRes = await client.query(
      "SELECT * FROM athletes WHERE qr_token = $1 OR id = (SELECT athlete_id FROM athlete_qr_aliases WHERE qr_token = $1) FOR UPDATE",
      [qrToken],
    );
    if (athleteRes.rows.length === 0) {
      await client.query("ROLLBACK");
      res.status(404).json({ error: "QR no reconocido." });
      return;
    }
    const athlete = athleteRes.rows[0];

    if (athlete.checked_in) {
      await client.query("COMMIT");
      res.json({
        status: "already_checked_in",
        fullName: athlete.full_name,
        route: athlete.route,
        jerseyCut: athlete.jersey_cut,
        jerseySize: athlete.jersey_size,
        bibNumber: athlete.bib_number,
      });
      return;
    }

    if (athlete.payment_status !== "PAID") {
      const sumRes = await client.query(
        "SELECT COALESCE(SUM(amount_usd_equiv), 0) AS paid FROM payments WHERE athlete_id = $1 AND status = 'APPROVED'",
        [athlete.id],
      );
      const owedUsd = Math.max(Number(athlete.total_amount_usd) - Number(sumRes.rows[0].paid), 0);
      await client.query("COMMIT");
      res.json({
        status: "blocked",
        paymentStatus: athlete.payment_status,
        fullName: athlete.full_name,
        owedUsd,
      });
      return;
    }

    // El dorsal puede haber sido asignado antes desde el CRM ("Aprobar Pago Completo");
    // solo se genera uno nuevo aquí si el atleta todavía no tiene, para no pisar el
    // que ya se le comunicó por certificado.
    let bibNumber = athlete.bib_number;
    if (bibNumber == null) {
      const bibRes = await client.query("SELECT nextval('bib_number_seq') AS bib");
      bibNumber = bibRes.rows[0].bib;
    }

    await client.query(
      "UPDATE athletes SET bib_number = $1, checked_in = true, checked_in_at = NOW() WHERE id = $2",
      [bibNumber, athlete.id],
    );

    await client.query("COMMIT");
    res.json({
      status: "checked_in",
      fullName: athlete.full_name,
      route: athlete.route,
      jerseyCut: athlete.jersey_cut,
      jerseySize: athlete.jersey_size,
      bibNumber,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Error en check-in:", err);
    res.status(500).json({ error: "No se pudo procesar el check-in." });
  } finally {
    client.release();
  }
});

// --- Certificado PDF -------------------------------------------------------

adminRouter.get("/athletes/:id/certificate", requireAdmin, async (req, res) => {
  const id = String(req.params.id);

  const athleteRes = await pool.query("SELECT * FROM athletes WHERE id = $1", [id]);
  if (athleteRes.rows.length === 0) {
    res.status(404).json({ error: "Atleta no encontrado." });
    return;
  }
  const athlete = athleteRes.rows[0];

  const pdfBuffer = await generateCertificatePdf({
    athleteId: athlete.id,
    fullName: athlete.full_name,
    ci: athlete.ci,
    route: athlete.route,
    jerseyCut: athlete.jersey_cut,
    jerseySize: athlete.jersey_size,
    bibNumber: athlete.bib_number,
    qrToken: athlete.qr_token,
    email: athlete.email ?? "",
  });

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="certificado-${athlete.ci}.pdf"`);
  res.send(pdfBuffer);
});

// --- Exportación Excel -----------------------------------------------------

const PAYMENT_STATUS_LABELS: Record<string, string> = {
  PAID: "Solvente",
  PARTIAL: "Por cuotas",
  PENDING_REVIEW: "Pendiente",
  REJECTED: "Rechazado",
};
const ROUTE_LABELS: Record<string, string> = { "33K_REDOMA": "33K Redoma", "22K_ILUSTRES": "22K Ilustres" };

function countBy<T>(items: T[], key: (item: T) => string): [string, number][] {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

adminRouter.get("/export", requireAdmin, async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT a.*, t.name AS team_name,
            COALESCE((SELECT SUM(p.amount_usd_equiv) FROM payments p WHERE p.athlete_id = a.id AND p.status = 'APPROVED'), 0) AS paid_usd
       FROM athletes a LEFT JOIN teams t ON t.id = a.team_id
      ORDER BY a.bib_number NULLS LAST, a.created_at, a.full_name`,
  );

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Reto Virgen de la Paz";
  workbook.created = new Date();

  const BRAND_DARK = "FF0B1220";
  const sheet = workbook.addWorksheet("Corredores", { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = [
    { header: "Dorsal", key: "bib", width: 9 },
    { header: "Nombre completo", key: "name", width: 34 },
    { header: "Cédula", key: "ci", width: 15 },
    { header: "Teléfono", key: "phone", width: 18 },
    { header: "Correo", key: "email", width: 32 },
    { header: "Estado", key: "state", width: 18 },
    { header: "Equipo", key: "team", width: 20 },
    { header: "Ruta", key: "route", width: 13 },
    { header: "Corte", key: "cut", width: 11 },
    { header: "Talla", key: "size", width: 8 },
    { header: "Pago", key: "pay", width: 12 },
    { header: "Pagado (USD)", key: "paid", width: 13 },
    { header: "Total (USD)", key: "total", width: 12 },
    { header: "Check-in", key: "checkin", width: 10 },
    { header: "Fecha de inscripción", key: "created", width: 20 },
  ];

  for (const a of rows) {
    sheet.addRow({
      bib: a.bib_number ?? "",
      name: a.full_name,
      ci: a.ci,
      phone: a.phone,
      email: a.email ?? "",
      state: a.state ?? "",
      team: a.team_name ?? "",
      route: ROUTE_LABELS[a.route] ?? a.route,
      cut: a.jersey_cut === "dama" ? "Dama" : "Caballero",
      size: a.jersey_size,
      pay: PAYMENT_STATUS_LABELS[a.payment_status] ?? a.payment_status,
      paid: Number(a.paid_usd),
      total: Number(a.total_amount_usd),
      checkin: a.checked_in ? "Sí" : "No",
      created: a.created_at ? new Date(a.created_at) : "",
    });
  }

  const header = sheet.getRow(1);
  header.height = 24;
  header.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: BRAND_DARK } };
    cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
  });
  sheet.eachRow((row, n) => {
    if (n === 1) return;
    row.alignment = { vertical: "middle" };
    row.eachCell((cell) => {
      cell.border = { bottom: { style: "thin", color: { argb: "FFE2E8F0" } } };
    });
    if (n % 2 === 0) row.eachCell((cell) => (cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF4F7FB" } }));
  });
  for (const key of ["bib", "size", "checkin", "pay", "route", "cut"]) sheet.getColumn(key).alignment = { horizontal: "center", vertical: "middle" };
  sheet.getColumn("bib").font = { bold: true };
  sheet.getColumn("paid").numFmt = '"$"#,##0.00';
  sheet.getColumn("total").numFmt = '"$"#,##0.00';
  sheet.getColumn("created").numFmt = "dd/mm/yyyy hh:mm";
  sheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sheet.columns.length } };

  // --- Hoja de resumen ---
  const summary = workbook.addWorksheet("Resumen");
  summary.columns = [{ width: 30 }, { width: 14 }];
  let r = 1;
  function addSection(title: string, entries: [string, number][]) {
    const titleRow = summary.getRow(r++);
    titleRow.getCell(1).value = title;
    titleRow.getCell(2).value = "Cantidad";
    titleRow.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: BRAND_DARK } };
    });
    for (const [label, n] of entries) {
      const row = summary.getRow(r++);
      row.getCell(1).value = label;
      row.getCell(2).value = n;
      row.getCell(2).alignment = { horizontal: "center" };
    }
    r++;
  }

  addSection("Total de corredores", [["Inscritos", rows.length]]);
  addSection("Por ruta", countBy(rows, (a) => ROUTE_LABELS[a.route] ?? a.route));
  addSection("Por estado de procedencia", countBy(rows, (a) => a.state ?? "Sin indicar"));
  addSection("Por estatus de pago", countBy(rows, (a) => PAYMENT_STATUS_LABELS[a.payment_status] ?? a.payment_status));
  for (const cut of JERSEY_CUTS) {
    const label = cut === "dama" ? "Tallas de jersey — Dama" : "Tallas de jersey — Caballero";
    const counts = JERSEY_SIZES_BY_CUT[cut].map((size): [string, number] => [
      size,
      rows.filter((a) => a.jersey_cut === cut && a.jersey_size === size).length,
    ]);
    addSection(label, counts);
  }

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", 'attachment; filename="corredores-reto-virgen-de-la-paz.xlsx"');
  await workbook.xlsx.write(res);
  res.end();
});

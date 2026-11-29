import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { readSession } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RegisterKind = "incidents" | "repairs" | "inventory";
const incidentStatuses = new Set(["Open", "In progress", "Waiting", "Resolved"]);
const repairStatuses = new Set(["Forwarded to Zonal IT", "In Repair", "Solved", "Returned to Branch", "Sent to Head Office"]);
const inventoryStatuses = new Set(["New", "Available", "Issued to Branch", "In Use", "Returned", "Other"]);

function isDate(value: unknown, required = false): value is string {
  if (typeof value !== "string" || (!required && !value)) return !required && value === "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function audit(userId: number, entityType: string, entityId: number, action: string, details: unknown) {
  db().prepare("INSERT INTO activity_log (user_id,entity_type,entity_id,action,details) VALUES (?,?,?,?,?)")
    .run(userId, entityType, entityId, action, JSON.stringify(details));
}

function requireAdmin(request: Request) {
  const session = readSession(request);
  if (!session) return { error: NextResponse.json({ error: "Sign in required." }, { status: 401 }) };
  if (session.role !== "super_admin") return { error: NextResponse.json({ error: "Only an administrator can modify or delete register records." }, { status: 403 }) };
  return { session };
}

export async function PATCH(request: Request) {
  const auth = requireAdmin(request);
  if ("error" in auth) return auth.error;
  const input = await request.json().catch(() => null);
  if (!input || !["incidents", "repairs", "inventory"].includes(input.kind)) {
    return NextResponse.json({ error: "Choose a valid register record." }, { status: 400 });
  }
  const database = db();
  const kind = input.kind as RegisterKind;

  if (kind === "incidents") {
    const id = String(input.id ?? "").trim();
    const branchName = String(input.branch ?? "").trim();
    const issue = String(input.issue ?? "").trim();
    const device = String(input.device ?? "").trim();
    const submittedAt = String(input.submitted_at ?? "").trim().replace("T", " ");
    const status = String(input.status ?? "");
    if (!id || !branchName || !issue || !device || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(submittedAt) || !incidentStatuses.has(status)) {
      return NextResponse.json({ error: "Enter valid incident details and submit time." }, { status: 400 });
    }
    const branch = database.prepare("SELECT id,name,code FROM branches WHERE name=? AND active=1").get(branchName) as { id: number; name: string; code: string } | undefined;
    if (!branch) return NextResponse.json({ error: "Select an active branch or sub-branch." }, { status: 400 });
    const ticket = database.prepare("SELECT id FROM tickets WHERE ticket_no=?").get(id) as { id: number } | undefined;
    if (!ticket) return NextResponse.json({ error: "Incident record not found." }, { status: 404 });
    const result = database.prepare(`UPDATE tickets SET branch_id=?,branch_name=?,branch_code=?,issue=?,device=?,
      reporter_login_id=?,created_at=?,status=?,solver_login_id=?,computer_ip=?,contact_phone=?,
      resolved_at=CASE WHEN ?='Resolved' THEN COALESCE(resolved_at,CURRENT_TIMESTAMP) ELSE NULL END,
      resolution_seconds=CASE WHEN ?='Resolved' THEN MAX(0,CAST((julianday(COALESCE(resolved_at,CURRENT_TIMESTAMP))-julianday(?))*86400 AS INTEGER)) ELSE NULL END,
      updated_at=CURRENT_TIMESTAMP WHERE ticket_no=?`)
      .run(branch.id, branch.name, branch.code, issue, device, String(input.user_id ?? "").trim(),
        submittedAt.length === 16 ? `${submittedAt}:00` : submittedAt, status, String(input.solver_id ?? "").trim(),
        String(input.computer_ip ?? "").trim().slice(0, 120), String(input.contact_phone ?? "").trim().slice(0, 120),
        status, status, submittedAt, id);
    if (!result.changes) return NextResponse.json({ error: "Incident record was not changed." }, { status: 409 });
    audit(auth.session.userId, "ticket", ticket.id, "admin_record_modified", { ticket: id });
    return NextResponse.json({ ok: true });
  }

  if (kind === "repairs") {
    const id = Number(input.id);
    const branchName = String(input.branch_name ?? "").trim();
    const device = String(input.device ?? "").trim();
    const receivedAt = String(input.received_at ?? "");
    const status = String(input.status ?? "");
    if (!Number.isSafeInteger(id) || id < 1 || !branchName || !device || device.length > 120 || !isDate(receivedAt, true) || !repairStatuses.has(status) ||
        !isDate(String(input.zonal_received_at ?? "")) || !isDate(String(input.delivered_at ?? ""))) {
      return NextResponse.json({ error: "Enter valid hardware repair details and dates." }, { status: 400 });
    }
    const branch = database.prepare("SELECT id,name FROM branches WHERE name=? AND active=1").get(branchName) as { id: number; name: string } | undefined;
    if (!branch) return NextResponse.json({ error: "Select an active branch or sub-branch." }, { status: 400 });
    const result = database.prepare(`UPDATE hardware_repairs SET branch_id=?,branch_name=?,sender=?,device=?,brand_model=?,serial_no=?,
      reported_problem=?,received_at=?,receiver=?,zonal_received_at=?,status=?,handover_to=?,delivered_at=?,
      destination=CASE WHEN ?='Returned to Branch' THEN 'branch' WHEN ?='Sent to Head Office' THEN 'head_office' ELSE destination END
      WHERE id=?`)
      .run(branch.id, branch.name, String(input.sender ?? "").trim().slice(0, 120), device,
        String(input.brand_model ?? "").trim().slice(0, 160), String(input.serial_no ?? "").trim().slice(0, 120),
        String(input.reported_problem ?? "").trim().slice(0, 2000), receivedAt,
        String(input.receiver ?? "").trim().slice(0, 120), String(input.zonal_received_at ?? ""), status,
        String(input.handover_to ?? "").trim().slice(0, 120), String(input.delivered_at ?? ""), status, status, id);
    if (!result.changes) return NextResponse.json({ error: "Hardware repair record not found." }, { status: 404 });
    audit(auth.session.userId, "hardware_repair", id, "admin_record_modified", { recordId: id });
    return NextResponse.json({ ok: true });
  }

  const id = Number(input.id);
  const item = String(input.item ?? "").trim();
  const dateReceived = String(input.date_received ?? "");
  const status = String(input.status ?? "");
  if (!Number.isSafeInteger(id) || id < 1 || !item || item.length > 120 || !isDate(dateReceived, true) || !inventoryStatuses.has(status) ||
      !isDate(String(input.date_supplied ?? "")) || !isDate(String(input.take_date ?? ""))) {
    return NextResponse.json({ error: "Enter valid inventory details and dates." }, { status: 400 });
  }
  const result = database.prepare(`UPDATE head_office_inventory SET item=?,date_received=?,received_from=?,brand_model=?,item_serial_no=?,
    status=?,signature_received=?,where_supplied=?,date_supplied=?,sign_it=?,take_date=?,remarks=? WHERE id=?`)
    .run(item, dateReceived, String(input.received_from ?? "").trim().slice(0, 120),
      String(input.brand_model ?? "").trim().slice(0, 160), String(input.item_serial_no ?? "").trim().slice(0, 120), status,
      String(input.signature_received ?? "").trim().slice(0, 120), String(input.where_supplied ?? "").trim().slice(0, 160),
      String(input.date_supplied ?? ""), String(input.sign_it ?? "").trim().slice(0, 120), String(input.take_date ?? ""),
      String(input.remarks ?? "").trim().slice(0, 1000), id);
  if (!result.changes) return NextResponse.json({ error: "Inventory record not found." }, { status: 404 });
  audit(auth.session.userId, "head_office_inventory", id, "admin_record_modified", { recordId: id });
  return NextResponse.json({ ok: true });
}

export async function DELETE(request: Request) {
  const auth = requireAdmin(request);
  if ("error" in auth) return auth.error;
  const input = await request.json().catch(() => null);
  if (!input || !["incidents", "repairs", "inventory"].includes(input.kind)) {
    return NextResponse.json({ error: "Choose a valid register record." }, { status: 400 });
  }
  const database = db();
  const kind = input.kind as RegisterKind;
  let entityId = 0;
  let result: { changes: number };
  if (kind === "incidents") {
    const id = String(input.id ?? "").trim();
    const ticket = database.prepare("SELECT id FROM tickets WHERE ticket_no=?").get(id) as { id: number } | undefined;
    if (!ticket) return NextResponse.json({ error: "Incident record not found." }, { status: 404 });
    entityId = ticket.id;
    database.prepare("DELETE FROM ticket_feedback WHERE ticket_id=?").run(ticket.id);
    result = database.prepare("DELETE FROM tickets WHERE ticket_no=?").run(id);
  } else {
    entityId = Number(input.id);
    if (!Number.isSafeInteger(entityId) || entityId < 1) return NextResponse.json({ error: "Choose a valid record ID." }, { status: 400 });
    result = kind === "repairs"
      ? database.prepare("DELETE FROM hardware_repairs WHERE id=?").run(entityId)
      : database.prepare("DELETE FROM head_office_inventory WHERE id=?").run(entityId);
  }
  if (!result.changes) return NextResponse.json({ error: "Record not found." }, { status: 404 });
  audit(auth.session.userId, kind === "incidents" ? "ticket" : kind === "repairs" ? "hardware_repair" : "head_office_inventory", entityId, "admin_record_deleted", { kind });
  return NextResponse.json({ ok: true });
}

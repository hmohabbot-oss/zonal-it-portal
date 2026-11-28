import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { readSession } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const branchDeviceTypes = new Set(["Computer", "Monitor", "Printer", "UPS", "Scanner", "Keyboard", "Mouse", "Other"]);
const zonalDeviceTypes = new Set(["Router", "Switch", "Firewall", "MikroTik router", ...branchDeviceTypes]);
const dhakaDate = () => new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit",
}).format(new Date());

function isDateOnly(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function recordActivity(userId: number, entityId: number, action: string, details: Record<string, string>) {
  db().prepare("INSERT INTO activity_log (user_id,entity_type,entity_id,action,details) VALUES (?,?,?,?,?)")
    .run(userId > 0 ? userId : null, "hardware_repair", entityId, action, JSON.stringify(details));
}

export async function GET(request: Request) {
  const session = readSession(request);
  if (!session) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  const rows = db().prepare(`SELECT id, branch_name, received_at, submitted_at, sender, device, brand_model,
    serial_no, receiver, zonal_received_at, reported_problem, status, delivered_at, handover_to, destination
    FROM hardware_repairs ${session.role === "branch_user" ? "WHERE branch_name=?" : ""} ORDER BY id DESC`)
    .all(...(session.role === "branch_user" ? [session.branchName] : []));
  return NextResponse.json(rows);
}

// Branch users create the queue item. Zonal IT/Admin must receive that item from the queue,
// so they cannot create a separate manual branch-hardware intake record.
export async function POST(request: Request) {
  const session = readSession(request);
  if (!session) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  if (session.role !== "branch_user") {
    return NextResponse.json({ error: "Create branch repair records from the Branch User submission queue." }, { status: 403 });
  }
  const input = await request.json().catch(() => null);
  if (!input || typeof input.device_category !== "string" || !branchDeviceTypes.has(input.device_category) ||
      typeof input.reported_problem !== "string" || !input.reported_problem.trim()) {
    return NextResponse.json({ error: "Choose a device type and describe the fault." }, { status: 400 });
  }
  if (!isDateOnly(input.submitted_date)) {
    return NextResponse.json({ error: "Choose a valid submission date." }, { status: 400 });
  }
  const device = input.device_category === "Other" ? String(input.other_device ?? "").trim() : input.device_category;
  if (!device || device.length > 120) {
    return NextResponse.json({ error: "Enter an item name up to 120 characters." }, { status: 400 });
  }
  try {
    const database = db();
    const branch = database.prepare("SELECT id,name,code FROM branches WHERE code=? AND active=1")
      .get(session.branchCode) as { id: number; name: string; code: string } | undefined;
    if (!branch) return NextResponse.json({ error: "Your account is not assigned to an active branch. Please sign out and sign in again after selecting your branch." }, { status: 403 });

    const result = database.prepare(`INSERT INTO hardware_repairs
      (branch_id, branch_name, received_at, submitted_at, sender, device, brand_model, serial_no,
       receiver, reported_problem, status, destination)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP, ?, ?, ?, ?, '', ?, 'Forwarded to Zonal IT', 'zonal')`)
      .run(branch.id, branch.name, input.submitted_date, session.username, device,
        String(input.brand_model ?? "").trim().slice(0, 160), String(input.serial_no ?? "").trim().slice(0, 120),
        input.reported_problem.trim().slice(0, 2000));
    const created = database.prepare(`SELECT id, branch_name, received_at, submitted_at, sender, device, brand_model,
      serial_no, receiver, zonal_received_at, reported_problem, status, delivered_at, handover_to, destination
      FROM hardware_repairs WHERE id=?`).get(Number(result.lastInsertRowid));
    if (!created) throw new Error("The repair record was inserted but could not be read back.");
    return NextResponse.json(created, { status: 201 });
  } catch (error) {
    console.error("Hardware repair submission failed:", error);
    const detail = error instanceof Error ? error.message : "Unknown database error";
    return NextResponse.json({ error: process.env.NODE_ENV === "production"
      ? "Could not save the hardware record. Please contact Zonal IT."
      : `Could not save the hardware record: ${detail}` }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  const session = readSession(request);
  if (!session) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  if (session.role === "branch_user") return NextResponse.json({ error: "Only Zonal IT can update workshop records." }, { status: 403 });
  const input = await request.json().catch(() => null);
  const id = Number(input?.id);
  if (!Number.isSafeInteger(id) || id < 1 || typeof input?.action !== "string") {
    return NextResponse.json({ error: "Choose a valid workshop action." }, { status: 400 });
  }

  const database = db();
  let result: { changes: number } | null = null;
  let action = "";
  let details: Record<string, string> = { by: session.username };

  if (input.action === "receive") {
    if (!isDateOnly(input.received_date)) return NextResponse.json({ error: "Choose the date received by Zonal IT." }, { status: 400 });
    result = database.prepare(`UPDATE hardware_repairs SET status='In Repair', receiver=?, zonal_received_at=?, destination='workshop'
      WHERE id=? AND status='Forwarded to Zonal IT'`)
      .run(session.username, input.received_date, id);
    action = "received_by_zonal_it";
    details = { by: session.username, receivedDate: input.received_date };
  } else if (input.action === "solve") {
    result = database.prepare("UPDATE hardware_repairs SET status='Solved' WHERE id=? AND status='In Repair'").run(id);
    action = "repair_solved";
  } else if (input.action === "handover") {
    const validDestinations = new Set(["Returned to Branch", "Sent to Head Office"]);
    if (!validDestinations.has(input.status) || !isDateOnly(input.delivered_at)) {
      return NextResponse.json({ error: "Choose a destination and valid handover date." }, { status: 400 });
    }
    const destination = input.status === "Returned to Branch" ? "branch" : "head_office";
    const destinationLabel = destination === "branch" ? "Branch" : "Head Office";
    result = database.prepare(`UPDATE hardware_repairs SET status=?, destination=?, delivered_at=?, handover_to=?
      WHERE id=? AND status='Solved'`)
      .run(input.status, destination, input.delivered_at, destinationLabel, id);
    action = "hardware_handed_over";
    details = { by: session.username, destination: destinationLabel, date: input.delivered_at };
  } else {
    return NextResponse.json({ error: "Unsupported workshop action." }, { status: 400 });
  }

  if (!result || !result.changes) return NextResponse.json({ error: "This record is not at the required stage or no longer exists." }, { status: 409 });
  recordActivity(session.userId, id, action, details);
  return NextResponse.json({ ok: true });
}

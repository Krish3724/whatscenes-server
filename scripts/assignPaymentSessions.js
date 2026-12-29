/**
 * Assign dated payment sessions to users by name or phone.
 *
 * Session IDs (payment-link config):
 *   pp-1212 → Sat, 12 Dec
 *   pp-1213 → Sun, 13 Dec
 *
 * Input JSON shape (array):
 * [
 *   { "name": "Ada Lovelace", "sessionId": "pp-1212" },
 *   { "phone": "9876543210", "sessionId": "pp-1213" },
 *   { "name": "Grace Hopper", "sessionId": "pp-1213", "experienceId": "piling-plates" }
 * ]
 *
 * Usage:
 *   node scripts/assignPaymentSessions.js --file ./session-assignments.json
 *   node scripts/assignPaymentSessions.js --file ./session-assignments.json --dry-run
 *
 * Matching:
 *   - phone: exact 10-digit match on user.phone.number
 *   - name: case-insensitive exact match on user.name (skips if 0 or >1 matches)
 */

require("dotenv").config();

const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const User = require("../src/models/User");

const VALID_SESSIONS = new Set(["pp-1212", "pp-1213"]);
const DEFAULT_EXPERIENCE = "piling-plates";

function getArg(flag) {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : null;
}

function normalizePhone(value) {
  const digits = String(value || "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  if (digits.length === 10) return digits;
  return digits;
}

function normalizeName(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

async function main() {
  const fileArg = getArg("--file");
  const dryRun = process.argv.includes("--dry-run");

  if (!fileArg) {
    console.error("Missing --file path to JSON assignments.");
    process.exit(1);
  }

  const filePath = path.resolve(fileArg);
  if (!fs.existsSync(filePath)) {
    console.error(`File not found: ${filePath}`);
    process.exit(1);
  }

  const rows = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!Array.isArray(rows) || !rows.length) {
    console.error("JSON must be a non-empty array.");
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGODB_URI);
  console.log(`Connected. ${dryRun ? "DRY RUN — no writes." : "Writing assignments."}`);

  const summary = {
    updated: 0,
    skipped: 0,
    missing: 0,
    ambiguous: 0,
    invalid: 0,
  };

  for (const [index, row] of rows.entries()) {
    const sessionId = String(row.sessionId || "").trim();
    const experienceId = String(row.experienceId || DEFAULT_EXPERIENCE).trim();
    const phone = normalizePhone(row.phone);
    const name = normalizeName(row.name);

    if (!VALID_SESSIONS.has(sessionId)) {
      console.warn(`[${index}] invalid sessionId: ${sessionId}`);
      summary.invalid += 1;
      continue;
    }

    let user = null;
    if (phone) {
      user = await User.findOne({ "phone.number": phone });
      if (!user) {
        console.warn(`[${index}] no user for phone ${phone}`);
        summary.missing += 1;
        continue;
      }
    } else if (name) {
      const matches = await User.find({
        name: { $regex: `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" },
      }).limit(5);
      if (!matches.length) {
        console.warn(`[${index}] no user for name "${row.name}"`);
        summary.missing += 1;
        continue;
      }
      if (matches.length > 1) {
        console.warn(
          `[${index}] ambiguous name "${row.name}" → ${matches.length} users; use phone`,
        );
        summary.ambiguous += 1;
        continue;
      }
      user = matches[0];
    } else {
      console.warn(`[${index}] row needs name or phone`);
      summary.invalid += 1;
      continue;
    }

    const next = {
      experienceId,
      sessionId,
      assignedAt: new Date(),
      assignedBy: "assignPaymentSessions",
    };

    const same =
      user.assignedSession?.sessionId === next.sessionId &&
      user.assignedSession?.experienceId === next.experienceId;

    if (same) {
      summary.skipped += 1;
      continue;
    }

    console.log(
      `${dryRun ? "WOULD SET" : "SET"} ${user.name || "(no name)"} ` +
        `${user.phone?.countryCode || ""}${user.phone?.number || ""} → ${sessionId}`,
    );

    if (!dryRun) {
      user.assignedSession = next;
      await user.save();
    }
    summary.updated += 1;
  }

  console.log("Done:", summary);
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err);
  try {
    await mongoose.disconnect();
  } catch {
    // ignore
  }
  process.exit(1);
});

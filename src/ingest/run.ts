import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { format } from "date-fns";
import { db } from "../db/connection";
import { and, eq, sql } from "drizzle-orm";
import { transactions } from "../db/schema";
import { getConfig, setConfig } from "../db/config";
import { getActiveAllowlist, findByRawSenderId, type AllowlistEntry } from "./allowlist";
import { openChatDb, queryMessages, type ChatMessage } from "./chatdb-reader";
import { parseMessage, type ParseOutcome } from "../parsers";
import { DATE_TIME_FORMAT } from "../parsers/utils";
import { ensureSchema } from "../db/bootstrap";
import { resolveInrAmount } from "./openrouter";
import { isNonTransactionNotice, resolveWithProofread } from "./proofread";
import { pushToVps } from "../sync/push-vps";
import { isCardBillNotice, pairsWithCardBill } from "./card-bill";
import { isAchDrAlert, isIndianClearing, isNachNotice, pairsWithAchDebit } from "./sip";

const BATCH_SIZE = 500;
const CURSOR_KEY = "chat_db_last_rowid";
const LAST_POLL_AT_KEY = "last_poll_at";
const KUMA_PUSH_SCRIPT = `${homedir()}/scripts/kuma_push.sh`;
const KUMA_MONITOR_NAME = "kharcha-mini-ingest";
// The AI key is fetched only when there are new messages: vault-run starts the Bitwarden CLI
// (~350 ms, ~190 MB) and about 96% of the 15-min runs find nothing to parse.
const VAULT_RUN = join(homedir(), ".local/bin/vault-run");
const WITH_KEY_CMD = [VAULT_RUN, "kharcha-mini.9router-key", "AI_API_KEY=password", "--", process.execPath, "run", import.meta.path];
// Set on the re-run so a vault-run that yields no key cannot loop.
const KEY_FETCHED_ENV = "KHARCHA_MINI_KEY_FETCHED";
// Every run ends itself before the poll job's 10-min cap. That cap kills only the first
// process of poll -> run.ts -> vault-run -> run.ts, and vault-run does not pass a kill on.
const RUN_DEADLINE_MS = 9 * 60_000;
// A big backlog stops taking new messages here, so the run still pushes and sends its heartbeat;
// the cursor moves per row, so the next run carries on. The deadline above is for real hangs.
const BATCH_BUDGET_MS = 7 * 60_000;
// The re-run under vault-run shares the first process's clock, so both stop together.
const STARTED_AT_ENV = "KHARCHA_MINI_STARTED_AT";
const STARTED_AT = Number(process.env[STARTED_AT_ENV]) || Date.now();
let keyProc: Bun.Subprocess | undefined;

function log(...parts: unknown[]): void {
  const ts = new Date().toISOString();
  // eslint-disable-next-line no-console
  console.log(`[${ts}]`, ...parts);
}

function logError(...parts: unknown[]): void {
  const ts = new Date().toISOString();
  // eslint-disable-next-line no-console
  console.error(`[${ts}]`, ...parts);
}

function dateToMinute(d: Date): string {
  return format(d, "yyyy-MM-dd HH:mm");
}

function computeFingerprint(
  senderId: string,
  amount: number,
  date: Date,
  referenceNumber: string | null | undefined,
): string {
  const dateKey = dateToMinute(date);
  const payload = referenceNumber
    ? `${referenceNumber}|${amount}|${dateKey}`
    : `${senderId}|${amount}|${dateKey}`;
  return createHash("sha256").update(payload).digest("hex");
}

async function sendHeartbeat(): Promise<void> {
  // Fire-and-forget kuma heartbeat using the machine's standard push driver.
  try {
    const proc = Bun.spawn(["bash", KUMA_PUSH_SCRIPT, KUMA_MONITOR_NAME], {
      stdout: "ignore",
      stderr: "ignore",
    });
    await proc.exited;
  } catch (err) {
    logError("heartbeat failed:", err instanceof Error ? err.message : err);
  }
}

async function upsertTransaction(
  msg: ChatMessage,
  outcome: ParseOutcome,
  allowlistEntry: AllowlistEntry | null,
): Promise<void> {
  const bankName = outcome.bankName ?? allowlistEntry?.bankName ?? null;
  const parserKey = outcome.parserKey ?? allowlistEntry?.parserKey ?? null;

  const parsed = outcome.parsed;
  // Known non-transactions (OTP, balance alert, promo) are skipped; the cursor still advances.
  // Card bill notices (amount + due date) are kept as ₹0 tombstones so kharcha-web's Cards view can read the latest bill.
  const isBill = isCardBillNotice(msg.text);
  if (isNonTransactionNotice(msg.text, bankName) && !isBill) return;
  // An unparsed SMS is kept as a failed ₹0 row so audit-reparse can recover it; kharcha-web drops ₹0 rows on ingest.
  let amount = parsed?.amount ?? 0;
  let needsReview = parsed?.needsReview ?? false;
  const currency = parsed?.currency ?? null;
  const originalAmount = parsed?.originalAmount ?? null;
  // Foreign-currency spend that never got an AI-resolved INR amount (regex
  // path, proofread unavailable/failed): convert via the fallback FX table so
  // a $8 charge never persists as ₹8. Flag for review either way.
  if (currency && currency !== "INR" && originalAmount !== null) {
    if (amount === originalAmount) {
      const resolved = resolveInrAmount(currency, originalAmount, null);
      amount = Math.round(resolved.amount * 100) / 100;
    }
    needsReview = true;
  }
  const merchant = parsed?.merchant ?? "Unknown";
  const type = parsed?.type ?? "expense";
  const dateText =
    parsed?.date ?? format(msg.date, DATE_TIME_FORMAT);
  const referenceNumber = parsed?.referenceNumber ?? null;
  const accountLast4 = parsed?.accountLast4 ?? null;
  const confidence = parsed?.confidence ?? "medium";

  const category = parsed?.category ?? "Other";
  // One card bill arrives twice: the bank debit (CRED, UPI) and the card's "payment received"
  // receipt. Pair only a debit with a receipt (same amount, within 3 days), each live row at most
  // once; store the second side as a tombstone so its GUID still blocks re-ingestion. Two debits
  // or two receipts with the same amount stay separate payments.
  let pairedBill = false;
  if (category === "Credit Card Payment") {
    const near = await db
      .select({
        merchant: transactions.merchant,
        deletedAt: transactions.deletedAt,
        rawText: transactions.rawText,
      })
      .from(transactions)
      .where(
        and(
          eq(transactions.category, "Credit Card Payment"),
          eq(transactions.amount, amount),
          sql`abs(julianday(${transactions.date}) - julianday(${dateText})) <= 3`,
        ),
      );
    pairedBill = pairsWithCardBill(near, merchant, msg.text);
  }

  // One SIP debit sends two SMS: the "Debit INR ... ACH-DR" alert (amount matches the bank
  // statement) and a later "NACH debit" notice (amount sometimes wrong). Keep the ACH-DR row;
  // store the NACH notice as a tombstone when an unpaired ACH-DR row exists the same day.
  if (!pairedBill && isIndianClearing(merchant) && isNachNotice(msg.text)) {
    const sameDay = await db
      .select({ rawText: transactions.rawText, deletedAt: transactions.deletedAt })
      .from(transactions)
      .where(
        and(
          sql`${transactions.merchant} LIKE '%CLEARING%'`,
          sql`substr(${transactions.date}, 1, 10) = substr(${dateText}, 1, 10)`,
        ),
      );
    pairedBill = pairsWithAchDebit(
      sameDay.map((r) => ({ isAchDr: isAchDrAlert(r.rawText), deletedAt: r.deletedAt })),
    );
  }

  const fingerprint = computeFingerprint(
    msg.senderId ?? "unknown",
    amount,
    msg.date,
    referenceNumber,
  );

  await db
    .insert(transactions)
    .values({
      type,
      amount,
      merchant,
      category,
      date: dateText,
      rawText: msg.text,
      senderId: msg.senderId ?? "unknown",
      bankName,
      parserKey,
      parsedBy: outcome.parsedBy,
      confidence,
      referenceNumber,
      accountLast4,
      fingerprint,
      sourceMessageGuid: msg.guid,
      syncStatus: "pending",
      currency: currency && currency !== "INR" ? currency : null,
      originalAmount: currency && currency !== "INR" ? originalAmount : null,
      needsReview: needsReview ? 1 : 0,
      deletedAt: pairedBill || isBill ? new Date().toISOString() : null,
    })
    .onConflictDoNothing({ target: transactions.sourceMessageGuid });
}

async function processBatch(
  cursor: number,
  bankCodes: string[],
): Promise<{ processed: number; nextCursor: number; errors: number; needsKey?: boolean }> {
  let chatDb;
  try {
    chatDb = openChatDb();
  } catch (err) {
    logError(
      "cannot open chat.db:",
      err instanceof Error ? err.message : err,
      "— grant Full Disk Access to /usr/local/bin/bun in System Settings → Privacy & Security → Full Disk Access",
    );
    return { processed: 0, nextCursor: cursor, errors: 0 };
  }

  let processed = 0;
  let errors = 0;
  let nextCursor = cursor;

  try {
    const messages = queryMessages(chatDb, {
      bankCodes,
      afterRowid: cursor,
      limit: BATCH_SIZE,
    });

    if (messages.length === 0) {
      log("no new messages after rowid", cursor);
      return { processed: 0, nextCursor: cursor, errors: 0 };
    }

    if (!process.env.AI_API_KEY) {
      // A keyless run would store unparsed messages as failed rows that are never retried.
      if (process.env[KEY_FETCHED_ENV]) throw new Error("vault-run gave no AI_API_KEY; new messages wait for the next run");
      return { processed: 0, nextCursor: cursor, errors: 0, needsKey: true };
    }

    log(`fetched ${messages.length} message(s) after rowid ${cursor}`);

    for (const msg of messages) {
      if (Date.now() - STARTED_AT > BATCH_BUDGET_MS) {
        log(`batch budget of 7 min used; ${messages.length - processed - errors} message(s) left for the next run`);
        break;
      }
      try {
        if (!msg.senderId) continue;

        const allowlistEntry = await findByRawSenderId(msg.senderId);
        const parserKey = allowlistEntry?.parserKey ?? null;
        const bankName = allowlistEntry?.bankName ?? null;
        const initialOutcome = parseMessage(parserKey, msg.text);
        const outcome = await resolveWithProofread(
          msg.text,
          bankName,
          initialOutcome,
          msg.date,
        );

        await upsertTransaction(msg, outcome, allowlistEntry);

        // Cursor advances per successfully-committed row, not per batch.
        await setConfig(CURSOR_KEY, String(msg.rowid));
        nextCursor = msg.rowid;
        processed++;
      } catch (err) {
        errors++;
        logError(
          `failed to process rowid ${msg.rowid}:`,
          err instanceof Error ? err.message : err,
        );
        // Continue to the next message; never let one bad row block the cursor.
      }
    }
  } finally {
    chatDb.close();
  }

  return { processed, nextCursor, errors };
}

async function main(): Promise<void> {
  setTimeout(() => {
    logError("ingest exceeded its 9-min deadline; exiting");
    // Stops a vault-run that hangs before it starts the re-run; a started re-run has its own deadline.
    keyProc?.kill("SIGKILL");
    process.exit(1);
  }, Math.max(0, RUN_DEADLINE_MS - (Date.now() - STARTED_AT))).unref();

  log("kharcha-mini ingest started");

  ensureSchema();

  const allowlist = await getActiveAllowlist();
  if (allowlist.length === 0) {
    log("sender allowlist is empty; nothing to poll. run: bun run seed:allowlist");
    await sendHeartbeat();
    return;
  }

  const bankCodes = allowlist.map((e) => e.bankCode);
  const cursor = Number((await getConfig(CURSOR_KEY)) ?? "0");

  const { processed, nextCursor, errors, needsKey } = await processBatch(
    cursor,
    bankCodes,
  );

  if (needsKey) {
    // Nothing was written yet; the re-run under vault-run does the whole cycle.
    keyProc = Bun.spawn(WITH_KEY_CMD, {
      stdout: "inherit",
      stderr: "inherit",
      env: { ...process.env, [KEY_FETCHED_ENV]: "1", [STARTED_AT_ENV]: String(STARTED_AT) },
    });
    const code = await keyProc.exited;
    // Without the key the new messages wait: a keyless run would store unparsed ones as
    // failed rows that are never retried. The next run tries again.
    if (code !== 0) logError(`re-run under vault-run exited ${code}; new messages wait for the next run`);
    process.exit(code);
  }

  log(
    `ingest finished: processed=${processed}, nextCursor=${nextCursor}, errors=${errors}`,
  );

  await setConfig(LAST_POLL_AT_KEY, new Date().toISOString());
  try {
    await pushToVps();
  } catch (err) {
    logError("vps push failed:", err instanceof Error ? err.message : err);
  }
  await sendHeartbeat();
}

main().catch((err) => {
  logError("ingest crashed:", err instanceof Error ? err.message : err);
  process.exit(1);
});

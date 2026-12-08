/**
 * Snack barcodes: which snack a scanned packet is, and tying a barcode to a
 * snack. The table is snack_barcodes (migrations/0037), one row per barcode.
 *
 * Who sees what follows the rest of the app: approved snacks are for
 * everyone, a pending snack only for the person who added it. A barcode on
 * someone else's pending snack is still reported (as "waiting"), so a second
 * person doesn't add the same packet again while the first waits for an admin.
 * A barcode on a rejected snack counts as unknown and can be used again.
 */

import type { SnackSummary } from "../../shared/types";
import { LATEST_PHOTO } from "./photoSql";

export type BarcodeOwner =
  | { kind: "snack"; snack: SnackSummary } // yours to check in
  | { kind: "waiting"; name: string; brand: string | null } // someone else's, not approved yet
  | { kind: "none" };

interface Row {
  id: string;
  name: string;
  brand: string | null;
  category: string;
  status: string;
  created_by: string | null;
  photoId: string | null;
}

/** The snack a barcode belongs to, as this person may see it. */
export async function findByBarcode(db: D1Database, code: string, viewerId: string): Promise<BarcodeOwner> {
  // A merged snack's barcodes move with the merge, but follow merged_into
  // anyway in case one was linked in between.
  const row = await db
    .prepare(
      `SELECT s.id, s.name, s.brand, s.category_id AS category, s.status, s.created_by, (${LATEST_PHOTO}) AS photoId
         FROM snack_barcodes b
         JOIN snacks s ON s.id = CASE
           WHEN (SELECT status FROM snacks WHERE id = b.snack_id) = 'merged'
             THEN (SELECT merged_into FROM snacks WHERE id = b.snack_id)
           ELSE b.snack_id END
        WHERE b.code = ?`,
    )
    .bind(code)
    .first<Row>();
  if (!row || (row.status !== "approved" && row.status !== "pending")) return { kind: "none" };
  if (row.status === "pending" && row.created_by !== viewerId) return { kind: "waiting", name: row.name, brand: row.brand };
  return {
    kind: "snack",
    snack: { id: row.id, name: row.name, brand: row.brand, category: row.category, status: row.status, photoId: row.photoId },
  };
}

export type LinkResult = { ok: true } | { ok: false; error: string; status: 400 | 404 | 409 };

/**
 * Put a barcode on a snack. The snack must be one this person can check in
 * (approved, or their own pending one). A barcode already on another live
 * snack is refused rather than moved, so nobody can quietly repoint a packet;
 * admins fix a wrong one from Admin > Snacks. Linking it again to the same
 * snack is fine and changes nothing.
 */
export async function linkBarcode(db: D1Database, code: string, snackId: string, userId: string, now: number): Promise<LinkResult> {
  const snack = await db
    .prepare(
      `SELECT id, status, created_by FROM snacks
        WHERE id = IFNULL((SELECT merged_into FROM snacks WHERE id = ?1 AND status = 'merged'), ?1)`,
    )
    .bind(snackId)
    .first<{ id: string; status: string; created_by: string | null }>();
  const usable = snack && (snack.status === "approved" || (snack.status === "pending" && snack.created_by === userId));
  if (!snack || !usable) return { ok: false, error: "Snack not found.", status: 404 };

  const current = await db
    .prepare(
      `SELECT b.snack_id, s.status, s.name FROM snack_barcodes b JOIN snacks s ON s.id = b.snack_id WHERE b.code = ?`,
    )
    .bind(code)
    .first<{ snack_id: string; status: string; name: string }>();
  if (current?.snack_id === snack.id) return { ok: true };
  if (current && current.status !== "rejected") {
    return { ok: false, error: `That barcode is already on ${current.name}.`, status: 409 };
  }

  // New, or taking over from a rejected snack. The WHERE repeats the
  // "only from a rejected snack" rule inside the write itself, so two people
  // linking the same packet at the same moment can't overwrite each other.
  const written = await db
    .prepare(
      `INSERT INTO snack_barcodes (code, snack_id, added_by, created_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (code) DO UPDATE SET snack_id = ?2, added_by = ?3, created_at = ?4
        WHERE (SELECT status FROM snacks WHERE id = snack_barcodes.snack_id) = 'rejected'`,
    )
    .bind(code, snack.id, userId, now)
    .run();
  if (written.meta.changes !== 1) return { ok: false, error: "Someone just added that barcode to another snack.", status: 409 };
  return { ok: true };
}

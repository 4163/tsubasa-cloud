import { sqlite } from './index.js';
import { normalizeVirtualPath } from '../virtualPath.js';

const outboxPathKeys = new Set(['virtualPath', 'oldVirtualPath', 'newVirtualPath', 'restoredPath']);

function migrateOutboxFilePaths(): void {
  const rows = sqlite.prepare(`
    SELECT id, payload_json AS payload FROM drive_outbox
    WHERE json_valid(payload_json) AND instr(payload_json, '/"') > 0
  `).all() as Array<{ id: string; payload: string }>;
  const update = sqlite.prepare('UPDATE drive_outbox SET payload_json = ? WHERE id = ?');
  for (const row of rows) {
    let changed = false;
    const payload: unknown = JSON.parse(row.payload, (key, value: unknown) => {
      if (outboxPathKeys.has(key) && typeof value === 'string' && value.length > 1 && value.endsWith('/')) {
        changed = true;
        return normalizeVirtualPath(value);
      }
      return value;
    });
    if (changed) update.run(JSON.stringify(payload), row.id);
  }
}

export function migrateFilePaths(): void {
  const collision = sqlite.prepare(`
    WITH targets AS (
      SELECT pool_id, rtrim(virtual_path, '/') AS target, count(*) AS copies
      FROM files WHERE virtual_path GLOB '/*/'
      GROUP BY pool_id, target
    )
    SELECT pool_id AS poolId, target FROM targets
    WHERE copies > 1 OR target = ''
       OR EXISTS (SELECT 1 FROM files WHERE pool_id = targets.pool_id AND virtual_path = targets.target)
       OR EXISTS (SELECT 1 FROM folders WHERE pool_id = targets.pool_id AND virtual_path = targets.target)
    LIMIT 1
  `).get() as { poolId: number; target: string } | undefined;
  if (collision) {
    throw new Error(`Cannot migrate file paths in pool ${collision.poolId}. Path collision at ${collision.target || '/'}.`);
  }

  sqlite.exec(`
    UPDATE files SET virtual_path = rtrim(virtual_path, '/') WHERE virtual_path GLOB '/*/';
    UPDATE pending_drive_sync SET virtual_path = rtrim(virtual_path, '/') WHERE virtual_path GLOB '/*/';
    UPDATE transfer_job_items SET virtual_path = rtrim(virtual_path, '/')
    WHERE virtual_path GLOB '/*/' AND job_id IN (
      SELECT id FROM transfer_jobs
      WHERE status IN ('pending', 'running', 'paused', 'failed')
         OR (kind = 'upload' AND status = 'completed')
    );
    UPDATE transfer_jobs
    SET metadata_json = json_set(metadata_json, '$.virtualPath', rtrim(json_extract(metadata_json, '$.virtualPath'), '/'))
    WHERE kind = 'upload' AND status != 'cancelled' AND json_valid(metadata_json)
      AND json_extract(metadata_json, '$.virtualPath') GLOB '/*/';
  `);
  migrateOutboxFilePaths();
}

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { computeEventHash, GENESIS_HASH } from '@berrycode/core';
import { afterEach, describe, expect, it } from 'vitest';
import { runSqliteMigrations } from '../src/sqlite-migrations.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('V2-R08 pause_reason backfill', () => {
  it('uses only the newest PAUSED transition; a reason-less newest pause backfills HUMAN_PAUSE', () => {
    const dir = mkdtempSync(join(tmpdir(), 'berry-mig-pause-'));
    temps.push(dir);
    const dbPath = join(dir, 'state.db');
    const db = new DatabaseSync(dbPath);
    runSqliteMigrations(db, { dbPath, targetVersion: 1 });
    const now = Date.now();
    db.prepare(
      "INSERT INTO runs (run_id,workspace_root,owner_session_id,owner_pid,lease_expires_at,tier,state,outcome,original_objective,current_objective,base_commit_sha,started_at,updated_at) VALUES ('r1','/tmp/ws-backfill','s1',1,?,'2','PAUSED',NULL,'o','o',?,?,?)",
    ).run(now, 'a'.repeat(40), now, now);
    const payloads = [
      { event: 'pause_or_stop', from: 'EXECUTING', to: 'PAUSED', pauseReason: 'C5_DEADLOCK' },
      { event: 'resume', from: 'PAUSED', to: 'EXECUTING' },
      { event: 'pause_or_stop', from: 'EXECUTING', to: 'PAUSED' },
    ].map((p) => JSON.stringify(p));
    let prev = GENESIS_HASH;
    const ins = db.prepare("INSERT INTO events (run_id,unit_id,kind,event_hash,payload_json,created_at) VALUES ('r1',NULL,'transition',?,?,?)");
    for (const p of payloads) {
      prev = computeEventHash(prev, 'transition', p);
      ins.run(prev, p, now);
    }
    runSqliteMigrations(db, { dbPath });
    const row = db.prepare("SELECT pause_reason FROM runs WHERE run_id='r1'").get() as { pause_reason: string };
    db.close();
    expect(row.pause_reason).toBe('HUMAN_PAUSE');
  });
});

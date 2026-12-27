import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { debugAnalysisStatus } from '../../../../src/db/schema/runs.js';

/**
 * Pins the nullable `error` failure-reason column on `debug_analysis_status`
 * (migration 0062): the Drizzle column, the SQL migration, and its journal
 * entry stay in lockstep without needing a live Postgres. The round-trip is
 * covered by the integration repository test.
 */

const ROOT = path.resolve(import.meta.dirname, '../../../..');

function readRoot(rel: string): string {
	return readFileSync(path.join(ROOT, rel), 'utf-8');
}

describe('debug_analysis_status schema — error column', () => {
	it('drizzle exposes a nullable `error` column', () => {
		expect(debugAnalysisStatus.error.name).toBe('error');
		expect(debugAnalysisStatus.error.notNull).toBe(false);
	});
});

describe('migration 0062_debug_analysis_status_error', () => {
	const sql = readRoot('src/db/migrations/0062_debug_analysis_status_error.sql');

	it('adds a nullable text `error` column to debug_analysis_status', () => {
		expect(sql).toMatch(/ALTER TABLE debug_analysis_status ADD COLUMN error TEXT/i);
		expect(sql.toLowerCase()).not.toContain('not null');
	});

	it('is registered in the journal after 0061 with a strictly greater `when`', () => {
		const journal = JSON.parse(readRoot('src/db/migrations/meta/_journal.json')) as {
			entries: Array<{ idx: number; tag: string; when: number }>;
		};
		const prev = journal.entries.find((e) => e.idx === 61);
		const curr = journal.entries.find((e) => e.idx === 62);
		expect(curr?.tag).toBe('0062_debug_analysis_status_error');
		expect(curr?.when ?? 0).toBeGreaterThan(prev?.when ?? Number.POSITIVE_INFINITY);
	});
});

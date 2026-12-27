import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgent } from '../../agents/registry.js';
import {
	clearDebugAnalysisStatus,
	getLlmCallsByRunId,
	getRunById,
	getRunLogs,
	markDebugAnalysisFailed,
	markDebugAnalysisRunning,
	storeDebugAnalysis,
} from '../../db/repositories/runsRepository.js';
import { getPMProvider } from '../../pm/index.js';
import type { AgentResult, CascadeConfig, ProjectConfig } from '../../types/index.js';
import { logger } from '../../utils/logging.js';
import { cleanupTempDir } from '../../utils/repo.js';

/**
 * Extract logs from the database and write them to a temp directory
 * in the same structure the debug agent expects.
 */
async function extractLogsToTempDir(runId: string): Promise<string> {
	const logDir = join(tmpdir(), `debug-${runId}-${Date.now()}`);
	fs.mkdirSync(logDir, { recursive: true });

	const logs = await getRunLogs(runId);
	if (logs?.cascadeLog) {
		fs.writeFileSync(join(logDir, 'cascade.log'), logs.cascadeLog, 'utf-8');
	}
	if (logs?.engineLog) {
		fs.writeFileSync(join(logDir, 'engine.log'), logs.engineLog, 'utf-8');
	}

	// Write LLM call request/response files
	const llmCalls = await getLlmCallsByRunId(runId);
	if (llmCalls.length > 0) {
		const llmCallsDir = join(logDir, 'llm-calls');
		fs.mkdirSync(llmCallsDir, { recursive: true });
		for (const call of llmCalls) {
			const num = call.callNumber.toString().padStart(4, '0');
			if (call.request) {
				fs.writeFileSync(join(llmCallsDir, `${num}.request`), call.request, 'utf-8');
			}
			if (call.response) {
				fs.writeFileSync(join(llmCallsDir, `${num}.response`), call.response, 'utf-8');
			}
		}
	}

	return logDir;
}

/**
 * Parse structured sections from the debug agent's markdown output.
 */
function parseDebugOutput(output: string): {
	summary: string;
	issues: string;
	timeline?: string;
	rootCause?: string;
	recommendations?: string;
} {
	const sections: Record<string, string> = {};
	let currentSection = '';
	const lines = output.split('\n');

	for (const line of lines) {
		const headerMatch = line.match(/^##\s+(.+)/);
		if (headerMatch) {
			currentSection = headerMatch[1].trim().toLowerCase();
		} else if (currentSection) {
			const key = currentSection;
			sections[key] = `${sections[key] ?? ''}${line}\n`;
		}
	}

	// Map various header names to our fields
	const findSection = (...keys: string[]): string | undefined => {
		for (const key of keys) {
			for (const [sectionKey, value] of Object.entries(sections)) {
				if (sectionKey.includes(key)) {
					return value.trim();
				}
			}
		}
		return undefined;
	};

	return {
		summary: findSection('summary', 'executive') ?? output.slice(0, 500),
		issues: findSection('issues', 'key issues', 'problems') ?? '',
		timeline: findSection('timeline', 'events'),
		rootCause: findSection('root cause', 'cause'),
		recommendations: findSection('recommendations', 'actions'),
	};
}

/**
 * Trigger debug analysis for a failed/timed_out run.
 *
 * Flow:
 * 1. Extract logs from DB to temp directory
 * 2. Run the debug agent
 * 3. Parse structured sections from output
 * 4. Store debug analysis in DB
 * 5. Post summary comment on original Trello card
 * 6. Cleanup temp directory
 */
function resolveWorkItemUrl(workItemId: string): string {
	try {
		const provider = getPMProvider();
		return provider.getWorkItemUrl(workItemId);
	} catch {
		return `https://trello.com/c/${workItemId}`;
	}
}

async function postDebugComment(
	workItemId: string,
	analyzedRunId: string,
	parsed: ReturnType<typeof parseDebugOutput>,
): Promise<void> {
	try {
		const provider = getPMProvider();
		const rootCauseText = parsed.rootCause
			? `**Root Cause:** ${parsed.rootCause.slice(0, 200)}\n\n`
			: '';
		const comment = `🔍 **Debug Analysis** (run: ${analyzedRunId.slice(0, 8)})\n\n${parsed.summary}\n\n${rootCauseText}_Full analysis stored in database._`;
		await provider.addComment(workItemId, comment);
	} catch (err) {
		logger.warn('Failed to post debug summary comment', {
			workItemId,
			error: String(err),
		});
	}
}

/**
 * Durably mark the analysis `failed` with a reason the dashboard/CLI can show.
 * Best-effort: a status-write error is logged, never allowed to mask the
 * original failure.
 */
async function recordDebugAnalysisFailure(analyzedRunId: string, reason: string): Promise<void> {
	await markDebugAnalysisFailed(analyzedRunId, reason).catch((statusErr) => {
		logger.warn('Failed to mark debug analysis failed', {
			analyzedRunId,
			error: String(statusErr),
		});
	});
}

/** The failure reason for a debug agent result, with a fallback when the engine gave none. */
function debugRunFailureReason(agentResult: AgentResult): string {
	const error = agentResult.error?.trim();
	if (error) return error;
	return `Debug agent run ${agentResult.runId ?? '(unknown run)'} failed without an error message`;
}

/** The failure reason for a thrown error, with a fallback when it carries no message. */
function thrownFailureReason(err: unknown): string {
	const message = (err instanceof Error ? err.message : String(err)).trim();
	return message || 'Debug analysis failed with an error that has no message';
}

export async function triggerDebugAnalysis(
	analyzedRunId: string,
	project: ProjectConfig,
	config: CascadeConfig,
	workItemId?: string,
): Promise<void> {
	const run = await getRunById(analyzedRunId);
	if (!run) {
		// `failed`-coverage gap (same class as the catch block below): the dashboard
		// already wrote a `running` marker at trigger time, and this bare `return`
		// neither clears it nor marks `failed`, so the row lingers and self-stales to
		// `idle` after `DEBUG_ANALYSIS_RUNNING_STALE_MS` rather than surfacing
		// `failed`. A missing run is a non-retryable terminal condition (the analyzed
		// run was deleted), so the bounded re-trigger CONFLICT window is acceptable.
		logger.warn('Run not found for debug analysis', { analyzedRunId });
		return;
	}

	logger.info('Starting debug analysis', {
		analyzedRunId,
		agentType: run.agentType,
		workItemId,
	});

	// Durable, cross-process `running` marker. The analysis runs in this worker
	// container while the dashboard API (a separate process) polls status, so an
	// in-memory flag is never visible to it. Idempotent: the dashboard may have
	// already marked running at trigger time.
	await markDebugAnalysisRunning(analyzedRunId);
	let logDir: string | undefined;
	try {
		logDir = await extractLogsToTempDir(analyzedRunId);

		const agentResult: AgentResult = await runAgent('debug', {
			logDir,
			originalWorkItemId: workItemId,
			originalWorkItemName: workItemId ? `Card ${workItemId}` : 'Unknown card',
			originalWorkItemUrl: workItemId ? resolveWorkItemUrl(workItemId) : '',
			prNumber: run.prNumber ?? undefined,
			detectedAgentType: run.agentType,
			project,
			config,
		});

		if (!agentResult.success) {
			// The debug agent itself failed (e.g. an engine/model error). `runAgent`
			// reports that as a failed result rather than a throw, so it must be
			// handled here: its output is not an analysis (typically empty or the
			// echoed input prompt), so store nothing, post nothing, and leave the
			// status row `failed` with the engine's reason instead of clearing it.
			const reason = debugRunFailureReason(agentResult);
			logger.warn('Debug analysis agent run failed', {
				analyzedRunId,
				debugRunId: agentResult.runId,
				error: reason,
			});
			await recordDebugAnalysisFailure(analyzedRunId, reason);
			return;
		}

		const parsed = parseDebugOutput(agentResult.output);

		await storeDebugAnalysis({
			analyzedRunId,
			debugRunId: agentResult.runId,
			summary: parsed.summary,
			issues: parsed.issues,
			timeline: parsed.timeline,
			recommendations: parsed.recommendations,
			rootCause: parsed.rootCause,
			severity:
				run.status === 'timed_out' ? 'timeout' : run.status === 'failed' ? 'failure' : 'manual',
		});

		if (workItemId && parsed.summary) {
			await postDebugComment(workItemId, analyzedRunId, parsed);
		}

		// Success: clear the lifecycle marker. The persisted debug_analyses row is
		// now the `completed` signal.
		await clearDebugAnalysisStatus(analyzedRunId);

		logger.info('Debug analysis completed', {
			analyzedRunId,
			debugRunId: agentResult.runId,
		});
	} catch (err) {
		// Thrown failure: persist `failed` (with the error message) so status
		// reflects the failed analysis (not `idle`) and surfaces the re-run
		// affordance. A failed-but-not-thrown agent result is handled above.
		//
		// Coverage caveat: this path only fires for catchable in-process errors. A
		// hard kill (watchdog timeout / OOM), or this runner's own early
		// `getRunById`-null return above, skip it; the lingering `running` row then
		// self-stales to `idle` after `DEBUG_ANALYSIS_RUNNING_STALE_MS` rather than
		// surfacing `failed`. (A worker-side throw *before* this runner is reached —
		// e.g. `processDashboardJob` failing to load the project config after the
		// dashboard already marked running — now marks `failed` at that site.)
		// Surfacing `failed` on hard kill (e.g. router-side reconciliation on
		// non-zero container exit) is a deliberate follow-up.
		await recordDebugAnalysisFailure(analyzedRunId, thrownFailureReason(err));
		throw err;
	} finally {
		if (logDir) {
			try {
				cleanupTempDir(logDir);
			} catch {
				// Ignore cleanup errors
			}
		}
	}
}

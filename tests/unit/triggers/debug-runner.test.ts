import fs from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/agents/registry.js', () => ({
	runAgent: vi.fn(),
}));

vi.mock('../../../src/db/repositories/runsRepository.js', () => ({
	getRunById: vi.fn(),
	getRunLogs: vi.fn(),
	getLlmCallsByRunId: vi.fn(),
	storeDebugAnalysis: vi.fn(),
	markDebugAnalysisRunning: vi.fn().mockResolvedValue(undefined),
	markDebugAnalysisFailed: vi.fn().mockResolvedValue(undefined),
	clearDebugAnalysisStatus: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../src/pm/index.js', () => ({
	getPMProvider: vi.fn(),
}));

vi.mock('../../../src/utils/logging.js', () => ({
	logger: {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	},
}));

vi.mock('../../../src/utils/repo.js', () => ({
	cleanupTempDir: vi.fn(),
}));

import { runAgent } from '../../../src/agents/registry.js';
import {
	clearDebugAnalysisStatus,
	getLlmCallsByRunId,
	getRunById,
	getRunLogs,
	markDebugAnalysisFailed,
	markDebugAnalysisRunning,
	storeDebugAnalysis,
} from '../../../src/db/repositories/runsRepository.js';
import type { PMProvider } from '../../../src/pm/index.js';
import { getPMProvider } from '../../../src/pm/index.js';
import { triggerDebugAnalysis } from '../../../src/triggers/shared/debug-runner.js';
import { logger } from '../../../src/utils/logging.js';

const mockPMProvider = { addComment: vi.fn() };

import type { CascadeConfig } from '../../../src/types/index.js';
import { createMockProject } from '../../helpers/factories.js';

const mockProject = createMockProject({ id: 'test-project' });

const mockConfig = {} as CascadeConfig;

describe('triggerDebugAnalysis', () => {
	beforeEach(() => {
		vi.mocked(getPMProvider).mockReturnValue(mockPMProvider as unknown as PMProvider);
	});

	it('returns early when run is not found', async () => {
		vi.mocked(getRunById).mockResolvedValue(null);

		await triggerDebugAnalysis('run-1', mockProject, mockConfig, 'card-1');

		expect(runAgent).not.toHaveBeenCalled();
	});

	it('extracts logs, runs debug agent, stores analysis, and posts comment', async () => {
		vi.mocked(getRunById).mockResolvedValue({
			id: 'run-1',
			agentType: 'implementation',
			status: 'failed',
			prNumber: 42,
		} as ReturnType<typeof getRunById> extends Promise<infer T> ? NonNullable<T> : never);

		vi.mocked(getRunLogs).mockResolvedValue({
			cascadeLog: 'cascade log content',
			llmistLog: 'llmist log content',
		} as ReturnType<typeof getRunLogs> extends Promise<infer T> ? NonNullable<T> : never);

		vi.mocked(getLlmCallsByRunId).mockResolvedValue([]);

		vi.mocked(runAgent).mockResolvedValue({
			success: true,
			output:
				'## Executive Summary\nThe agent failed.\n\n## Key Issues\nIssue 1\n\n## Root Cause\nMissing config\n',
			runId: 'debug-run-1',
		});

		vi.mocked(storeDebugAnalysis).mockResolvedValue('da-1');

		await triggerDebugAnalysis('run-1', mockProject, mockConfig, 'card-1');

		// Should call runAgent with debug type
		expect(runAgent).toHaveBeenCalledWith(
			'debug',
			expect.objectContaining({
				originalWorkItemId: 'card-1',
				prNumber: 42,
				detectedAgentType: 'implementation',
				project: mockProject,
				config: mockConfig,
			}),
		);

		// Should store analysis
		expect(storeDebugAnalysis).toHaveBeenCalledWith(
			expect.objectContaining({
				analyzedRunId: 'run-1',
				debugRunId: 'debug-run-1',
				summary: 'The agent failed.',
				issues: 'Issue 1',
				rootCause: 'Missing config',
				severity: 'failure',
			}),
		);

		// Should post Trello comment
		expect(mockPMProvider.addComment).toHaveBeenCalledWith(
			'card-1',
			expect.stringContaining('Debug Analysis'),
		);
	});

	it('sets severity to timeout for timed_out runs', async () => {
		vi.mocked(getRunById).mockResolvedValue({
			id: 'run-1',
			agentType: 'implementation',
			status: 'timed_out',
		} as ReturnType<typeof getRunById> extends Promise<infer T> ? NonNullable<T> : never);

		vi.mocked(getRunLogs).mockResolvedValue(null);
		vi.mocked(getLlmCallsByRunId).mockResolvedValue([]);

		vi.mocked(runAgent).mockResolvedValue({
			success: true,
			output: '## Executive Summary\nTimeout.\n',
			runId: 'debug-run-2',
		});

		vi.mocked(storeDebugAnalysis).mockResolvedValue('da-2');

		await triggerDebugAnalysis('run-1', mockProject, mockConfig);

		expect(storeDebugAnalysis).toHaveBeenCalledWith(
			expect.objectContaining({
				severity: 'timeout',
			}),
		);
	});

	it('marks the analysis running at start and clears the status on success', async () => {
		vi.mocked(getRunById).mockResolvedValue({
			id: 'run-1',
			agentType: 'implementation',
			status: 'failed',
		} as ReturnType<typeof getRunById> extends Promise<infer T> ? NonNullable<T> : never);

		vi.mocked(getRunLogs).mockResolvedValue(null);
		vi.mocked(getLlmCallsByRunId).mockResolvedValue([]);

		vi.mocked(runAgent).mockResolvedValue({
			success: true,
			output: '## Executive Summary\nFailed.\n',
			runId: 'debug-run-status',
		});

		vi.mocked(storeDebugAnalysis).mockResolvedValue('da-status');

		await triggerDebugAnalysis('run-1', mockProject, mockConfig);

		expect(markDebugAnalysisRunning).toHaveBeenCalledWith('run-1');
		expect(storeDebugAnalysis).toHaveBeenCalledWith(
			expect.objectContaining({ analyzedRunId: 'run-1', summary: 'Failed.' }),
		);
		// Success clears the durable status row; the persisted analysis is then
		// the `completed` signal.
		expect(clearDebugAnalysisStatus).toHaveBeenCalledWith('run-1');
		expect(markDebugAnalysisFailed).not.toHaveBeenCalled();
	});

	describe('when the debug agent run fails without throwing', () => {
		// Regression (WAT-1768): `runAgent` resolves a failed result instead of
		// throwing on engine errors. The engine's echoed input prompt must never be
		// stored as a `completed` analysis summary, and the status must read `failed`
		// with the engine's own error.
		const echoedPrompt =
			'Analyze and process the work item with ID: undefined. The work item data has been pre-loaded.';

		beforeEach(() => {
			vi.mocked(getRunById).mockResolvedValue({
				id: 'run-1',
				agentType: 'respond-to-review',
				status: 'completed',
			} as ReturnType<typeof getRunById> extends Promise<infer T> ? NonNullable<T> : never);
			vi.mocked(getRunLogs).mockResolvedValue(null);
			vi.mocked(getLlmCallsByRunId).mockResolvedValue([]);
		});

		it('marks failed with the engine error and stores no analysis, posts no comment, keeps the status row', async () => {
			vi.mocked(runAgent).mockResolvedValue({
				success: false,
				output: echoedPrompt,
				error: 'Model not found: google/gemini-3-flash-preview',
				runId: 'debug-run-failed',
			});

			await triggerDebugAnalysis('run-1', mockProject, mockConfig, 'card-1');

			expect(markDebugAnalysisRunning).toHaveBeenCalledWith('run-1');
			expect(markDebugAnalysisFailed).toHaveBeenCalledWith(
				'run-1',
				'Model not found: google/gemini-3-flash-preview',
			);
			expect(storeDebugAnalysis).not.toHaveBeenCalled();
			expect(mockPMProvider.addComment).not.toHaveBeenCalled();
			expect(clearDebugAnalysisStatus).not.toHaveBeenCalled();
		});

		it('records a fallback reason naming the debug run when the result has no error text', async () => {
			vi.mocked(runAgent).mockResolvedValue({
				success: false,
				output: echoedPrompt,
				error: '   ',
				runId: 'debug-run-noerr',
			});

			await triggerDebugAnalysis('run-1', mockProject, mockConfig);

			expect(markDebugAnalysisFailed).toHaveBeenCalledTimes(1);
			const reason = vi.mocked(markDebugAnalysisFailed).mock.calls[0][1];
			expect(reason).toContain('debug-run-noerr');
			expect(reason).not.toContain(echoedPrompt);
			expect(storeDebugAnalysis).not.toHaveBeenCalled();
			expect(clearDebugAnalysisStatus).not.toHaveBeenCalled();
		});

		it('logs a warning when the durable failed-write itself fails, without throwing', async () => {
			vi.mocked(runAgent).mockResolvedValue({
				success: false,
				output: '',
				error: 'Model not found: x',
				runId: 'debug-run-dbdown',
			});
			vi.mocked(markDebugAnalysisFailed).mockRejectedValueOnce(new Error('DB unavailable'));

			await expect(triggerDebugAnalysis('run-1', mockProject, mockConfig)).resolves.toBeUndefined();

			expect(logger.warn).toHaveBeenCalledWith(
				'Failed to mark debug analysis failed',
				expect.objectContaining({ analyzedRunId: 'run-1' }),
			);
			expect(storeDebugAnalysis).not.toHaveBeenCalled();
			expect(clearDebugAnalysisStatus).not.toHaveBeenCalled();
		});
	});

	it('marks the analysis failed (durably) when the agent throws', async () => {
		vi.mocked(getRunById).mockResolvedValue({
			id: 'run-1',
			agentType: 'implementation',
			status: 'failed',
		} as ReturnType<typeof getRunById> extends Promise<infer T> ? NonNullable<T> : never);

		vi.mocked(getRunLogs).mockResolvedValue(null);
		vi.mocked(getLlmCallsByRunId).mockResolvedValue([]);

		vi.mocked(runAgent).mockRejectedValue(new Error('Agent crashed'));

		await expect(triggerDebugAnalysis('run-1', mockProject, mockConfig)).rejects.toThrow(
			'Agent crashed',
		);

		expect(markDebugAnalysisRunning).toHaveBeenCalledWith('run-1');
		// Failure persists `failed` and must NOT clear the status (status should
		// read `failed`, not `idle`).
		expect(markDebugAnalysisFailed).toHaveBeenCalledWith('run-1', 'Agent crashed');
		expect(clearDebugAnalysisStatus).not.toHaveBeenCalled();
	});

	it('records a non-empty fallback reason when the agent throws an error with no message', async () => {
		vi.mocked(getRunById).mockResolvedValue({
			id: 'run-1',
			agentType: 'implementation',
			status: 'failed',
		} as ReturnType<typeof getRunById> extends Promise<infer T> ? NonNullable<T> : never);
		vi.mocked(getRunLogs).mockResolvedValue(null);
		vi.mocked(getLlmCallsByRunId).mockResolvedValue([]);
		vi.mocked(runAgent).mockRejectedValue(new Error(''));

		await expect(triggerDebugAnalysis('run-1', mockProject, mockConfig)).rejects.toThrow();

		expect(markDebugAnalysisFailed).toHaveBeenCalledTimes(1);
		const reason = vi.mocked(markDebugAnalysisFailed).mock.calls[0][1];
		expect(reason.trim()).not.toBe('');
	});

	it('logs a warning but still throws the original error when the durable failed-write itself fails', async () => {
		vi.mocked(getRunById).mockResolvedValue({
			id: 'run-1',
			agentType: 'implementation',
			status: 'failed',
		} as ReturnType<typeof getRunById> extends Promise<infer T> ? NonNullable<T> : never);

		vi.mocked(getRunLogs).mockResolvedValue(null);
		vi.mocked(getLlmCallsByRunId).mockResolvedValue([]);

		vi.mocked(runAgent).mockRejectedValue(new Error('Agent crashed'));
		// The durable `failed` write itself errors (e.g. DB unavailable); it must
		// not mask or replace the original agent failure.
		vi.mocked(markDebugAnalysisFailed).mockRejectedValueOnce(new Error('DB unavailable'));

		await expect(triggerDebugAnalysis('run-1', mockProject, mockConfig)).rejects.toThrow(
			'Agent crashed',
		);

		expect(markDebugAnalysisFailed).toHaveBeenCalledWith('run-1', 'Agent crashed');
		expect(logger.warn).toHaveBeenCalledWith(
			'Failed to mark debug analysis failed',
			expect.objectContaining({ analyzedRunId: 'run-1' }),
		);
		expect(clearDebugAnalysisStatus).not.toHaveBeenCalled();
	});

	it('sets severity to manual for completed runs', async () => {
		vi.mocked(getRunById).mockResolvedValue({
			id: 'run-1',
			agentType: 'implementation',
			status: 'completed',
		} as ReturnType<typeof getRunById> extends Promise<infer T> ? NonNullable<T> : never);

		vi.mocked(getRunLogs).mockResolvedValue(null);
		vi.mocked(getLlmCallsByRunId).mockResolvedValue([]);

		vi.mocked(runAgent).mockResolvedValue({
			success: true,
			output: '## Executive Summary\nCompleted analysis.\n',
			runId: 'debug-run-manual',
		});

		vi.mocked(storeDebugAnalysis).mockResolvedValue('da-manual');

		await triggerDebugAnalysis('run-1', mockProject, mockConfig);

		expect(storeDebugAnalysis).toHaveBeenCalledWith(
			expect.objectContaining({
				severity: 'manual',
			}),
		);
	});

	it('does not post comment when no workItemId', async () => {
		vi.mocked(getRunById).mockResolvedValue({
			id: 'run-1',
			agentType: 'implementation',
			status: 'failed',
		} as ReturnType<typeof getRunById> extends Promise<infer T> ? NonNullable<T> : never);

		vi.mocked(getRunLogs).mockResolvedValue(null);
		vi.mocked(getLlmCallsByRunId).mockResolvedValue([]);

		vi.mocked(runAgent).mockResolvedValue({
			success: true,
			output: '## Executive Summary\nFailed.\n',
			runId: 'debug-run-3',
		});

		vi.mocked(storeDebugAnalysis).mockResolvedValue('da-3');

		await triggerDebugAnalysis('run-1', mockProject, mockConfig);

		expect(mockPMProvider.addComment).not.toHaveBeenCalled();
	});

	it('writes LLM call files to temp dir', async () => {
		vi.mocked(getRunById).mockResolvedValue({
			id: 'run-1',
			agentType: 'splitting',
			status: 'failed',
		} as ReturnType<typeof getRunById> extends Promise<infer T> ? NonNullable<T> : never);

		vi.mocked(getRunLogs).mockResolvedValue({
			cascadeLog: 'log',
			llmistLog: null,
		} as ReturnType<typeof getRunLogs> extends Promise<infer T> ? NonNullable<T> : never);

		vi.mocked(getLlmCallsByRunId).mockResolvedValue([
			{ callNumber: 1, request: 'req1', response: 'res1' },
			{ callNumber: 2, request: 'req2', response: 'res2' },
		] as Awaited<ReturnType<typeof getLlmCallsByRunId>>);

		vi.mocked(runAgent).mockResolvedValue({
			success: true,
			output: '## Executive Summary\nAnalysis\n',
			runId: 'debug-run-4',
		});

		vi.mocked(storeDebugAnalysis).mockResolvedValue('da-4');

		// Spy on fs to verify file writes
		const writeFileSpy = vi.spyOn(fs, 'writeFileSync');
		const mkdirSpy = vi.spyOn(fs, 'mkdirSync');

		await triggerDebugAnalysis('run-1', mockProject, mockConfig);

		// Should have created the llm-calls directory
		expect(mkdirSpy).toHaveBeenCalledWith(expect.stringContaining('llm-calls'), {
			recursive: true,
		});

		// Should have written request/response files
		expect(writeFileSpy).toHaveBeenCalledWith(
			expect.stringContaining('0001.request'),
			'req1',
			'utf-8',
		);
		expect(writeFileSpy).toHaveBeenCalledWith(
			expect.stringContaining('0001.response'),
			'res1',
			'utf-8',
		);
		expect(writeFileSpy).toHaveBeenCalledWith(
			expect.stringContaining('0002.request'),
			'req2',
			'utf-8',
		);

		writeFileSpy.mockRestore();
		mkdirSpy.mockRestore();
	});
});

describe('parseDebugOutput (via triggerDebugAnalysis)', () => {
	it('parses all structured sections from markdown', async () => {
		vi.mocked(getRunById).mockResolvedValue({
			id: 'run-1',
			agentType: 'implementation',
			status: 'failed',
		} as ReturnType<typeof getRunById> extends Promise<infer T> ? NonNullable<T> : never);

		vi.mocked(getRunLogs).mockResolvedValue(null);
		vi.mocked(getLlmCallsByRunId).mockResolvedValue([]);

		const debugOutput = [
			'## Executive Summary',
			'The agent encountered a fatal error during PR creation.',
			'',
			'## Key Issues',
			'1. GitHub API returned 403',
			'2. Token was expired',
			'',
			'## Timeline of Events',
			'1. Started implementation',
			'2. Attempted PR creation',
			'3. Failed with 403',
			'',
			'## Root Cause',
			'The GitHub token had expired and was not refreshed.',
			'',
			'## Recommendations',
			'1. Add token refresh logic',
			'2. Add better error handling',
		].join('\n');

		vi.mocked(runAgent).mockResolvedValue({
			success: true,
			output: debugOutput,
			runId: 'debug-run-5',
		});

		vi.mocked(storeDebugAnalysis).mockResolvedValue('da-5');

		await triggerDebugAnalysis('run-1', mockProject, mockConfig, 'card-1');

		expect(storeDebugAnalysis).toHaveBeenCalledWith(
			expect.objectContaining({
				summary: 'The agent encountered a fatal error during PR creation.',
				issues: expect.stringContaining('GitHub API returned 403'),
				timeline: expect.stringContaining('Started implementation'),
				rootCause: 'The GitHub token had expired and was not refreshed.',
				recommendations: expect.stringContaining('Add token refresh logic'),
			}),
		);
	});

	it('uses output slice as summary fallback when no sections found', async () => {
		vi.mocked(getRunById).mockResolvedValue({
			id: 'run-1',
			agentType: 'implementation',
			status: 'failed',
		} as ReturnType<typeof getRunById> extends Promise<infer T> ? NonNullable<T> : never);

		vi.mocked(getRunLogs).mockResolvedValue(null);
		vi.mocked(getLlmCallsByRunId).mockResolvedValue([]);

		vi.mocked(runAgent).mockResolvedValue({
			success: true,
			output: 'Unstructured analysis without headers.',
			runId: 'debug-run-6',
		});

		vi.mocked(storeDebugAnalysis).mockResolvedValue('da-6');

		await triggerDebugAnalysis('run-1', mockProject, mockConfig);

		expect(storeDebugAnalysis).toHaveBeenCalledWith(
			expect.objectContaining({
				summary: 'Unstructured analysis without headers.',
				issues: '',
			}),
		);
	});
});

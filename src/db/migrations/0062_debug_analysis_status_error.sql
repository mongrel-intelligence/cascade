-- Add a nullable failure reason to the debug-analysis lifecycle status row.
-- Written alongside status = 'failed' (e.g. the debug engine's "Model not found"
-- error) so the dashboard and CLI can show why the analysis failed; reset to
-- NULL when the analysis is re-marked 'running'.
ALTER TABLE debug_analysis_status ADD COLUMN error TEXT DEFAULT NULL;

export {
  DEFAULT_EVAL_SLOT,
  activateInitialBaseline,
  candidateHashOf,
  canonicalJson,
  getActiveCandidate,
  getCandidateByHash,
  getCandidateById,
  listAudit,
  recordCandidate,
  type EvalActiveRecord,
  type EvalAuditRecord,
  type EvalCandidateRecord,
} from './registry.js';
export {
  runPairedEvaluation,
  type EvalVerdict,
  type PairedEvaluationInput,
  type PairedEvaluationResult,
  type RecordedMeasurements,
} from './runner.js';

/**
 * Cross-session long-term memory pipeline exports.
 *
 * @experimental Introduced in v0.1.6; contract may evolve before v0.2.0.
 */
export {
  DEFAULT_MEMORY_CONFIG,
  memoryConfigOf,
  parseMemoryConfig,
  type MemoryConfig,
} from './config.js';
export {
  redactMemoryText,
  type RedactionResult,
} from './redact.js';
export {
  isEligibleForMemoryExtraction,
  latestExtractedSeqFor,
  MEMORY_EXTRACT_TASK_KIND,
  queryMemoryExtractions,
  runMemoryExtractionTask,
  scheduleMemoryExtraction,
  type MemoryExtractionEligibilityInput,
  type MemoryExtractionRecord,
  type RunMemoryExtractionInput,
  type ScheduleMemoryExtractionInput,
} from './extract.js';
export {
  consolidateMemories,
  defaultMemoriesRoot,
  forgetMemoryItem,
  listMemoryItems,
  readMemoryItemAndTouch,
  setMemoryItemPinned,
  type ConsolidationResult,
  type MemoryItemRecord,
} from './consolidate.js';
export {
  mountMemoryIndexFragment,
  renderMemoryIndex,
} from './prompt-index.js';
export {
  createMemoryService,
  type ExtendedMemoryService,
  type MemoryServiceOptions,
} from './service.js';

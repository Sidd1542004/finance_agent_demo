// The agent runs' checkpoint collections (checkpointer.js), without LangGraph,
// so Reset (seed.js) can empty them without loading it.

import mongoose from 'mongoose';

export const CHECKPOINT_COLLECTIONS = Object.freeze({ checkpoints: 'orchestrator_checkpoints', writes: 'orchestrator_checkpoint_writes' });
// A run abandoned mid-way: its checkpoints go 30 days after its last step (a TTL index).
export const CHECKPOINT_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Reset: every run's checkpoints (the runs themselves are demo data, seed.js). */
export async function clearCheckpoints() {
  const db = mongoose.connection.db;
  if (!db) return { checkpoints: 0, writes: 0 };
  const [a, b] = await Promise.all([db.collection(CHECKPOINT_COLLECTIONS.checkpoints).deleteMany({}), db.collection(CHECKPOINT_COLLECTIONS.writes).deleteMany({})]);
  return { checkpoints: a.deletedCount, writes: b.deletedCount };
}

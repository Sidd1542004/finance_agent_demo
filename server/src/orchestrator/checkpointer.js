// Where an agent run's graph keeps its place between requests (LangGraph's
// MongoDBSaver), on the app's own MongoDB connection (docs/agentic-analysis.md
// §10.3). The thread id is the run id (runs.js), never a conversation thread.
//
// Collections: orchestrator_checkpoints and orchestrator_checkpoint_writes.
// Cleanup: a run's checkpoints are deleted when it ends (completed, failed or
// cancelled); a TTL index removes any left by a run abandoned mid-way, 30 days
// after its last step. Reset (seed.js) empties both collections.
//
// What is in a checkpoint is the graph's state only: record ids, compact views
// from the tools (no invoice text, no email bodies, no bank details) and the
// proposals; never the person's session.

import mongoose from 'mongoose';
import { MongoDBSaver } from '@langchain/langgraph-checkpoint-mongodb';

import { CHECKPOINT_COLLECTIONS, CHECKPOINT_TTL_SECONDS } from './checkpointStore.js';

export { CHECKPOINT_COLLECTIONS, CHECKPOINT_TTL_SECONDS };

let saver = null;

/** The shared saver for this process (indexes, the TTL one included, made on first use). */
export async function checkpointer() {
  if (saver) return saver;
  if (mongoose.connection.readyState !== 1) throw new Error('The database is not connected.');
  const made = new MongoDBSaver({
    client: mongoose.connection.getClient(),
    dbName: mongoose.connection.name,
    checkpointCollectionName: CHECKPOINT_COLLECTIONS.checkpoints,
    checkpointWritesCollectionName: CHECKPOINT_COLLECTIONS.writes,
    ttl: CHECKPOINT_TTL_SECONDS,
  });
  const problems = await made.setup();
  if (problems.length) throw new Error(`The checkpoint indexes could not be made: ${problems.map((p) => p?.message || String(p)).join('; ')}`);
  saver = made;
  return saver;
}

/** A run that has ended keeps no checkpoints. */
export async function deleteCheckpoints(runId) {
  await (await checkpointer()).deleteThread(String(runId));
}

/** For the tests: forget the saver, as a restarted process would. */
export function forgetCheckpointer() {
  saver = null;
}

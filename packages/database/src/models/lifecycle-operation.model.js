import mongoose from 'mongoose';
import {
  LifecycleAction,
  LifecycleOperationStatus,
  LifecycleSource,
  LIFECYCLE_REASON_MAX_LENGTH,
} from '@hellodeploy/contracts';

const { Schema } = mongoose;

const operationErrorSchema = new Schema(
  {
    code: { type: String, required: true, maxlength: 64 },
    message: { type: String, required: true, maxlength: 500 },
  },
  { _id: false },
);

/**
 * One requested lifecycle change (pause, resume, restart, reconcile, freeze,
 * unfreeze) and its outcome. This is the durable intent: the web writes it
 * before anything is queued, and the worker's reconciler re-dispatches any
 * record a Redis outage or crash left ACCEPTED. Messages are safe for project
 * members to read — never secrets, hostnames of other projects or shell output.
 */
const lifecycleOperationSchema = new Schema(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    action: { type: String, enum: Object.values(LifecycleAction), required: true },
    status: {
      type: String,
      enum: Object.values(LifecycleOperationStatus),
      default: LifecycleOperationStatus.ACCEPTED,
    },
    stage: { type: String, default: 'ACCEPTED', maxlength: 64 },
    source: { type: String, enum: Object.values(LifecycleSource), required: true },
    actorId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    actorRole: { type: String, default: null, maxlength: 32 },
    reason: { type: String, default: null, maxlength: LIFECYCLE_REASON_MAX_LENGTH },
    // The project's lifecycle.version this operation was accepted at.
    fenceVersion: { type: Number, required: true, min: 0 },
    idempotencyKey: { type: String, default: null, maxlength: 128 },
    correlationId: { type: String, default: null, maxlength: 128 },
    // Resume only: the retained release it brings back.
    deploymentId: { type: Schema.Types.ObjectId, ref: 'Deployment', default: null },
    scheduleId: { type: Schema.Types.ObjectId, ref: 'LifecycleSchedule', default: null },
    // Resume through a normal gated deployment (latest commit or another
    // retained release) instead of restarting the retained release in place.
    // The pipeline completes it on success; the reconciler fails it otherwise.
    viaDeploymentId: { type: Schema.Types.ObjectId, ref: 'Deployment', default: null },
    resumeMode: {
      type: String,
      enum: ['RETAINED', 'LATEST_COMMIT', 'RELEASE', 'REBUILD', null],
      default: null,
    },
    attempts: { type: Number, default: 0, min: 0 },
    dispatchedAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    heartbeatAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    error: { type: operationErrorSchema, default: null },
    resultSummary: { type: String, default: null, maxlength: 500 },
  },
  {
    timestamps: true,
    collection: 'lifecycle_operations',
  },
);

lifecycleOperationSchema.index({ projectId: 1, createdAt: -1 });
lifecycleOperationSchema.index({ status: 1, updatedAt: 1 });
lifecycleOperationSchema.index(
  { projectId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
);

export const LifecycleOperation =
  mongoose.models.LifecycleOperation ??
  mongoose.model('LifecycleOperation', lifecycleOperationSchema);

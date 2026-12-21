import mongoose from 'mongoose';
import {
  ProjectStatus,
  DeploymentMode,
  RuntimeType,
  DetectionStatus,
  BuildStrategy,
  DesiredRuntimeState,
  ObservedRuntimeState,
  LifecycleSource,
  LIFECYCLE_REASON_MAX_LENGTH,
} from '@hellodeploy/contracts';

const { Schema } = mongoose;

const buildConfigurationSchema = new Schema(
  {
    buildCommand: { type: String, default: null },
    startCommand: { type: String, default: null },
    outputDirectory: { type: String, default: null },
    applicationPort: { type: Number, default: null, min: 1, max: 65535 },
    healthCheckPath: { type: String, default: '/' },
    applicationRoot: { type: String, default: '.', maxlength: 255 },
    // WSGI/ASGI entry point (`module:attribute`) for Python strategies only.
    applicationModule: { type: String, default: null, maxlength: 200 },
    // Owner Dockerfile, relative to the application root (dockerfile_v1 only).
    dockerfilePath: { type: String, default: null, maxlength: 255 },
    // Prebuilt image reference as the owner entered it (oci_image_v1 only).
    imageReference: { type: String, default: null, maxlength: 512 },
  },
  { _id: false },
);

const buildFiltersSchema = new Schema(
  {
    includedPaths: { type: [String], default: [] },
    ignoredPaths: { type: [String], default: [] },
  },
  { _id: false },
);

const maintenanceModeSchema = new Schema(
  {
    enabled: { type: Boolean, default: false },
    message: { type: String, default: null },
    enabledAt: { type: Date, default: null },
  },
  { _id: false },
);

// The last push that should have deployed but did not. It is written after the
// webhook has already answered GitHub, so the project page is where it surfaces.
const triggerFailureSchema = new Schema(
  {
    at: { type: Date, required: true },
    commitSha: { type: String, default: null, maxlength: 40 },
    reason: { type: String, required: true, maxlength: 500 },
  },
  { _id: false },
);

const lifecycleErrorSchema = new Schema(
  {
    code: { type: String, required: true, maxlength: 64 },
    message: { type: String, required: true, maxlength: 500 },
    at: { type: Date, required: true },
  },
  { _id: false },
);

// Desired runtime state is the owner's (or an admin's, or a schedule's) intent;
// observed state is what the worker last verified. They are kept apart so a
// crash between the two is visible and the reconciler can finish the job.
// Missing on legacy projects: they read as RUNNING and derive the rest from
// activeDeploymentId, so no migration has to touch them.
const lifecycleSchema = new Schema(
  {
    desiredState: {
      type: String,
      enum: Object.values(DesiredRuntimeState),
      default: DesiredRuntimeState.RUNNING,
    },
    observedState: {
      type: String,
      enum: [...Object.values(ObservedRuntimeState), null],
      default: null,
    },
    pausedAt: { type: Date, default: null },
    pausedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    pauseReason: { type: String, default: null, maxlength: LIFECYCLE_REASON_MAX_LENGTH },
    pauseSource: { type: String, enum: [...Object.values(LifecycleSource), null], default: null },
    // Fencing token: every accepted lifecycle mutation increments it, and the
    // worker refuses to start, route or finalize for an operation whose
    // version is no longer current.
    version: { type: Number, default: 0, min: 0 },
    pendingOperationId: { type: Schema.Types.ObjectId, ref: 'LifecycleOperation', default: null },
    lastOperationId: { type: Schema.Types.ObjectId, ref: 'LifecycleOperation', default: null },
    lastError: { type: lifecycleErrorSchema, default: null },
    // Set while a resume holds a running-app slot it has not filled yet.
    capacityReservedAt: { type: Date, default: null },
    observedAt: { type: Date, default: null },
  },
  { _id: false },
);

// The latest push that a pause or freeze stopped from deploying. Only the latest
// is kept: GitHub retries and redeliveries make an exact count unreliable.
const skippedCommitSchema = new Schema(
  {
    commitSha: { type: String, required: true, maxlength: 40 },
    branch: { type: String, default: null, maxlength: 255 },
    at: { type: Date, required: true },
    deliveryId: { type: String, default: null, maxlength: 100 },
    blockedBy: { type: String, required: true, maxlength: 32 },
  },
  { _id: false },
);

const deploymentFreezeSchema = new Schema(
  {
    enabled: { type: Boolean, default: false },
    actorId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    reason: { type: String, default: null, maxlength: LIFECYCLE_REASON_MAX_LENGTH },
    at: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
    // An expiry clears only the freeze it was set with, never a newer one.
    version: { type: Number, default: 0, min: 0 },
    lastSkipped: { type: skippedCommitSchema, default: null },
  },
  { _id: false },
);

const reviewFlagSchema = new Schema(
  {
    active: { type: Boolean, default: false },
    reason: { type: String, default: null, maxlength: 200 },
    flaggedAt: { type: Date, default: null },
  },
  { _id: false },
);

const detectionIssueSchema = new Schema(
  {
    level: { type: String, enum: ['ERROR', 'WARNING', 'INFO'], required: true },
    message: { type: String, required: true, maxlength: 500 },
  },
  { _id: false },
);

const detectionSchema = new Schema(
  {
    status: {
      type: String,
      enum: Object.values(DetectionStatus),
      default: DetectionStatus.NOT_RUN,
    },
    issues: { type: [detectionIssueSchema], default: [] },
    checkedCommitSha: { type: String, default: null, maxlength: 40 },
    checkedAt: { type: Date, default: null },
    detectedConfiguration: { type: buildConfigurationSchema, default: null },
    // What detection found, kept apart from runtimeType so a project deployed
    // from its own container image can switch back to a HelloDeploy build.
    detectedRuntimeType: { type: String, enum: Object.values(RuntimeType), default: null },
    recommendedBuildStrategy: {
      type: String,
      enum: Object.values(BuildStrategy),
      default: null,
    },
    strategyRationale: { type: String, default: null, maxlength: 500 },
    requiredEnvironmentVariables: {
      type: [String],
      default: [],
      validate: {
        validator: (names) => names.length <= 100,
        message: 'Too many detected environment variable names.',
      },
    },
  },
  { _id: false },
);

const projectSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 100 },
    slug: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
      maxlength: 63,
    },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    status: {
      type: String,
      enum: Object.values(ProjectStatus),
      default: ProjectStatus.DRAFT,
    },
    repositoryId: { type: Schema.Types.ObjectId, ref: 'Repository', default: null },
    runtimeType: {
      type: String,
      enum: Object.values(RuntimeType),
      default: null,
    },
    // Missing/null preserves the pre-strategy generated-image behavior.
    buildStrategy: {
      type: String,
      enum: Object.values(BuildStrategy),
      default: null,
    },
    productionBranch: { type: String, default: null, trim: true, maxlength: 255 },
    deploymentMode: {
      type: String,
      enum: Object.values(DeploymentMode),
      default: DeploymentMode.MANUAL,
    },
    buildConfiguration: { type: buildConfigurationSchema, default: () => ({}) },
    buildFilters: { type: buildFiltersSchema, default: () => ({}) },
    platformSubdomain: {
      type: String,
      default: null,
      trim: true,
      lowercase: true,
      maxlength: 63,
    },
    activeDeploymentId: { type: Schema.Types.ObjectId, ref: 'Deployment', default: null },
    deployHookTokenHash: { type: String, default: null },
    configurationVersion: { type: Number, default: 1 },
    environmentVersion: { type: Number, default: 1, min: 1 },
    detection: { type: detectionSchema, default: () => ({}) },
    // Random key that groups this project's anonymized study rows; deleted with the project.
    studyKey: { type: String, default: null },
    notificationPreference: {
      type: String,
      enum: ['ALL', 'FAILURE_ONLY', 'NONE'],
      default: 'ALL',
    },
    maintenanceMode: { type: maintenanceModeSchema, default: () => ({}) },
    reviewFlag: { type: reviewFlagSchema, default: () => ({}) },
    lastTriggerFailure: { type: triggerFailureSchema, default: null },
    archivedAt: { type: Date, default: null },
    suspendedAt: { type: Date, default: null },
    suspensionReason: { type: String, default: null, maxlength: 500 },
    lifecycle: { type: lifecycleSchema, default: () => ({}) },
    deploymentFreeze: { type: deploymentFreezeSchema, default: () => ({}) },
  },
  {
    timestamps: true,
    collection: 'projects',
  },
);

projectSchema.index({ ownerId: 1 });
projectSchema.index({ status: 1 });
projectSchema.index(
  { platformSubdomain: 1 },
  {
    unique: true,
    partialFilterExpression: { platformSubdomain: { $type: 'string' } },
  },
);
projectSchema.index({ activeDeploymentId: 1 }, { sparse: true });
// Reconciler scan: paused projects and projects with an operation in flight.
projectSchema.index({ 'lifecycle.desiredState': 1 });
projectSchema.index({ 'lifecycle.pendingOperationId': 1 }, { sparse: true });

export const Project = mongoose.models.Project ?? mongoose.model('Project', projectSchema);

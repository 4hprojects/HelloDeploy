import mongoose from 'mongoose';
import {
  RESOURCE_PRESETS,
  RESOURCE_REQUEST_REASON_MAX_LENGTH,
  ResourceRequestStatus,
} from '@hellodeploy/contracts';

const { Schema } = mongoose;

/**
 * An owner's request for a larger runtime size. Approval writes a PROJECT
 * quota override; this record keeps who asked, why and what was decided.
 */
const resourceRequestSchema = new Schema(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    presetKey: {
      type: String,
      enum: RESOURCE_PRESETS.map((preset) => preset.key),
      required: true,
    },
    memoryMb: { type: Number, required: true, min: 1 },
    cpuCores: { type: Number, required: true, min: 0 },
    previousMemoryMb: { type: Number, required: true, min: 1 },
    previousCpuCores: { type: Number, required: true, min: 0 },
    reason: {
      type: String,
      required: true,
      trim: true,
      maxlength: RESOURCE_REQUEST_REASON_MAX_LENGTH,
    },
    status: {
      type: String,
      enum: Object.values(ResourceRequestStatus),
      default: ResourceRequestStatus.PENDING,
    },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date, default: null },
    adminNote: { type: String, default: null, trim: true, maxlength: 1000 },
  },
  { timestamps: true, collection: 'resource_requests' },
);

// One open request per project.
resourceRequestSchema.index(
  { projectId: 1 },
  { unique: true, partialFilterExpression: { status: ResourceRequestStatus.PENDING } },
);
resourceRequestSchema.index({ status: 1, createdAt: 1 });

export const ResourceRequest =
  mongoose.models.ResourceRequest ?? mongoose.model('ResourceRequest', resourceRequestSchema);

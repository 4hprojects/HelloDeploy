import mongoose from 'mongoose';
import { SCHEDULE_ACTIONS, ScheduleKind } from '@hellodeploy/contracts';

const { Schema } = mongoose;

/**
 * A planned pause or resume at a local time in the owner's timezone. The
 * worker's scheduler claims a due run by moving `nextRunAt` forward with a
 * conditional update, so two workers never run one occurrence twice, and the
 * occurrence key doubles as the operation's idempotency key.
 */
const lifecycleScheduleSchema = new Schema(
  {
    projectId: { type: Schema.Types.ObjectId, ref: 'Project', required: true },
    action: { type: String, enum: SCHEDULE_ACTIONS, required: true },
    kind: { type: String, enum: Object.values(ScheduleKind), required: true },
    timezone: { type: String, required: true, maxlength: 64 },
    localTime: { type: String, required: true, match: /^([01]\d|2[0-3]):[0-5]\d$/ },
    localDate: { type: String, default: null, match: /^\d{4}-\d{2}-\d{2}$/ },
    daysOfWeek: { type: [Number], default: [] },
    runAt: { type: Date, default: null },
    nextRunAt: { type: Date, default: null },
    enabled: { type: Boolean, default: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    lastOccurrenceKey: { type: String, default: null, maxlength: 128 },
    lastRunAt: { type: Date, default: null },
    lastResult: {
      type: new Schema(
        {
          status: { type: String, required: true, maxlength: 32 },
          code: { type: String, default: null, maxlength: 64 },
          message: { type: String, default: null, maxlength: 300 },
          skippedOccurrences: { type: Number, default: 0 },
        },
        { _id: false },
      ),
      default: null,
    },
  },
  { timestamps: true },
);

lifecycleScheduleSchema.index({ enabled: 1, nextRunAt: 1 });
lifecycleScheduleSchema.index({ projectId: 1, createdAt: -1 });

export const LifecycleSchedule = mongoose.model(
  'LifecycleSchedule',
  lifecycleScheduleSchema,
  'lifecycle_schedules',
);

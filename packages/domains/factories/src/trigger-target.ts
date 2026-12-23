/** Where the runs of a schedule or a webhook go. */
interface TriggerTarget {
  readonly factory_id: string;
  readonly queue_id: string;
  readonly arm_id: string;
}

interface TargetChange {
  readonly factoryId?: string | undefined;
  readonly queueId?: string | undefined;
  readonly armId?: string | undefined;
}

/** Where they go after a change. A variant belongs to one factory, so another factory lets go of it unless a new one is named too. */
export const targetAfter = (existing: TriggerTarget, change: TargetChange): TriggerTarget => {
  const factory_id = change.factoryId?.trim() || existing.factory_id;
  return {
    factory_id,
    queue_id: change.queueId?.trim() || existing.queue_id,
    arm_id: change.armId?.trim() || (factory_id === existing.factory_id ? existing.arm_id : "auto"),
  };
};
